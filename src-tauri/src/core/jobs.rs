//! `agentdeck --jobs-mcp`: HuddlePane's own MCP server, "huddle", for bots
//! that have Blender.
//!
//! Code that a bot runs through a Blender MCP server runs in the Blender the
//! user has open, which freezes until it is done. This server runs long work
//! (builds, renders, checks of big files) in a headless Blender of its own and
//! lets the bot wait for it here, outside Blender.
//!
//! Every bot turn starts its own server, so the jobs are kept on disk, where
//! all of them see them, in `<data root>/jobs/<id>/`:
//! - `job.json`: what runs ([`JobFile`]), with the pid of Blender once it runs
//! - `output.log`: what Blender prints
//! - `exit`: its exit code once it ended, or `error: ...` if it did not start
//!
//! A job is watched by a small process of its own, `agentdeck --jobs-keep
//! <dir>`, and not by the server: the server ends with the bot's turn, and on
//! Windows a program it started directly would inherit the pipes of the bot's
//! agent and keep them open while it runs.
//!
//! The protocol is MCP over stdio: JSON-RPC 2.0, one message per line. Nothing
//! else may be printed to stdout.

use std::fs::File;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::fsutil;
use super::runner::{CommandRunner, SystemRunner};

/// The server's name in the bots' MCP config.
pub const SERVER_NAME: &str = "huddle";
/// Jobs that may run at once, over all bots: each headless Blender takes
/// about 1 GB of memory.
const MAX_RUNNING: usize = 3;
const MAX_WAIT_SECS: u64 = 300;
const DEFAULT_WAIT_SECS: u64 = 120;
/// Output returned by `wait_for_job`.
const TAIL_CHARS: usize = 4000;
/// Ended jobs are removed after this long.
const KEEP_SECS: u64 = 7 * 24 * 60 * 60;
/// A job older than this is not running any more, whatever has its pid now.
const MAX_AGE_SECS: u64 = 24 * 60 * 60;
/// How long a new job may take to show its pid.
const START_SECS: u64 = 15;
const PROTOCOL: &str = "2025-06-18";

/// `job.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct JobFile {
    id: String,
    program: String,
    script: String,
    #[serde(default)]
    blend_file: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    /// Unix seconds.
    started: u64,
    /// The process that watches Blender.
    #[serde(default)]
    keeper: Option<u32>,
    /// Blender, once it runs.
    #[serde(default)]
    pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum State {
    Running,
    /// With the exit code, if known.
    Ended(Option<i32>),
    /// Blender did not start; why.
    NotStarted(String),
}

/// How a job's keeper is started.
enum Keeper {
    /// `<exe> --jobs-keep <dir>`.
    Process(PathBuf),
    /// On a thread of this process (tests).
    #[cfg(test)]
    Thread,
}

pub struct Jobs {
    dir: PathBuf,
    keeper: Keeper,
    /// Blender, or `None` to look for it ([`find_blender`]).
    blender: Option<PathBuf>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn alive(pid: Option<u32>) -> bool {
    pid.is_some_and(|pid| !fsutil::wait_for_exit(pid, Duration::ZERO))
}

/// `1 min 5 s`.
fn took(secs: u64) -> String {
    match secs {
        0..60 => format!("{secs} s"),
        60..3600 => format!("{} min {} s", secs / 60, secs % 60),
        _ => format!("{} h {} min", secs / 3600, secs % 3600 / 60),
    }
}

/// A path as it can be compared with another for the same file.
fn file_key(path: &str) -> String {
    let p = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let p = p.to_string_lossy();
    if cfg!(windows) {
        p.replace('/', "\\").to_lowercase()
    } else {
        p.into_owned()
    }
}

/// Do not open a console window.
fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Blender: `BLENDER_PATH`, `blender` on PATH, the Blender that is open, or
/// one in the usual place.
fn find_blender() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("BLENDER_PATH").filter(|p| !p.is_empty()) {
        let path = PathBuf::from(path);
        return match path.is_file() {
            true => Ok(path),
            false => Err(format!(
                "BLENDER_PATH is set to {}, but there is no file there. Tell the User.",
                path.display()
            )),
        };
    }
    if let Some(path) = SystemRunner.which("blender") {
        return Ok(path);
    }
    if let Some(path) = open_blender() {
        return Ok(path);
    }
    let mut found: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        let base = std::env::var_os("ProgramFiles").map(PathBuf::from);
        let base = base.unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        let dirs = std::fs::read_dir(base.join("Blender Foundation"));
        found.extend(
            dirs.into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path().join("blender.exe"))
                .filter(|p| p.is_file()),
        );
        // The newest version last.
        found.sort();
    } else {
        found.push("/Applications/Blender.app/Contents/MacOS/Blender".into());
        found.retain(|p| p.is_file());
    }
    found.pop().ok_or_else(|| {
        "Blender was not found: it is not open, not on PATH and BLENDER_PATH is not set. Tell the \
         User; they can set BLENDER_PATH to Blender's program file."
            .to_string()
    })
}

/// The program of a running Blender.
fn open_blender() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Process -Name blender -ErrorAction SilentlyContinue | \
         ForEach-Object { $_.Path } | Select-Object -First 1",
    ])
    .stdin(Stdio::null())
    .stderr(Stdio::null());
    no_window(&mut cmd);
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let path = PathBuf::from(text.trim());
    (!text.trim().is_empty() && path.is_file()).then_some(path)
}

/// Held while a job is started, so that two servers do not both start the
/// last one allowed.
struct StartLock(PathBuf);

impl Drop for StartLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Jobs {
    /// The jobs in `dir`, kept by `<exe> --jobs-keep`.
    pub fn new(dir: PathBuf, exe: PathBuf) -> Self {
        Self {
            dir,
            keeper: Keeper::Process(exe),
            blender: None,
        }
    }

    fn job_dir(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    fn read(&self, id: &str) -> Option<JobFile> {
        fsutil::read_json(&self.job_dir(id).join("job.json"))
            .ok()
            .flatten()
    }

    /// All jobs, newest first.
    fn all(&self) -> Vec<JobFile> {
        let mut jobs: Vec<JobFile> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| self.read(&e.file_name().to_string_lossy()))
            .collect();
        jobs.sort_by(|a, b| b.started.cmp(&a.started).then(b.id.cmp(&a.id)));
        jobs
    }

    fn state(&self, job: &JobFile) -> State {
        let dir = self.job_dir(&job.id);
        let ended = || {
            let text = std::fs::read_to_string(dir.join("exit")).ok()?;
            let text = text.trim();
            Some(match text.strip_prefix("error: ") {
                Some(why) => State::NotStarted(why.to_string()),
                None => State::Ended(text.parse().ok()),
            })
        };
        if let Some(state) = ended() {
            return state;
        }
        let age = now_secs().saturating_sub(job.started);
        let starting = job.keeper.is_none() && job.pid.is_none() && age < START_SECS;
        if age < MAX_AGE_SECS && (starting || alive(job.keeper) || alive(job.pid)) {
            return State::Running;
        }
        // It may have ended just now.
        ended().unwrap_or(State::Ended(None))
    }

    /// When it ended, in Unix seconds.
    fn end(&self, job: &JobFile) -> Option<u64> {
        let meta = std::fs::metadata(self.job_dir(&job.id).join("exit")).ok()?;
        let at = meta.modified().ok()?.duration_since(SystemTime::UNIX_EPOCH);
        at.ok().map(|d| d.as_secs())
    }

    /// Remove jobs that ended more than [`KEEP_SECS`] ago.
    pub fn clean(&self) {
        let old = now_secs().saturating_sub(KEEP_SECS);
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let remove = match self.read(&entry.file_name().to_string_lossy()) {
                Some(job) => job.started < old && self.state(&job) != State::Running,
                // Half written, or not ours: by its age.
                None => entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .is_some_and(|t| t.as_secs() < old),
            };
            if remove {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }

    fn lock(&self) -> Result<StartLock, String> {
        let path = self.dir.join(".start.lock");
        for _ in 0..100 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => return Ok(StartLock(path)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Left by a server that died while it started a job.
                    let stale = std::fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|d| d > Duration::from_secs(30));
                    if stale {
                        let _ = std::fs::remove_file(&path);
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("The job could not be started: {e}.")),
            }
        }
        Err("Another bot is starting a background Blender. Try again in a moment.".into())
    }

    /// `start_background_blender`.
    fn start(
        &self,
        script: &str,
        blend: Option<&str>,
        args: Vec<String>,
    ) -> Result<String, String> {
        let full = |p: &str| std::path::absolute(p).unwrap_or_else(|_| PathBuf::from(p));
        let script = full(script);
        if !script.is_file() {
            return Err(format!(
                "There is no script at {}. Write the Python script to a .py file first and give \
                 its full path.",
                script.display()
            ));
        }
        let blend = blend.map(full);
        if let Some(blend) = &blend
            && !blend.is_file()
        {
            return Err(format!(
                "There is no .blend file at {}. Give the full path of a saved file, or leave \
                 blend_file out and let the script open or make one.",
                blend.display()
            ));
        }
        let program = match &self.blender {
            Some(p) => p.clone(),
            None => find_blender()?,
        };
        let blend = blend.map(|b| b.to_string_lossy().into_owned());

        std::fs::create_dir_all(&self.dir).map_err(|e| format!("The job folder failed: {e}."))?;
        let lock = self.lock()?;
        let running: Vec<JobFile> = self
            .all()
            .into_iter()
            .filter(|j| self.state(j) == State::Running)
            .collect();
        if let Some(blend) = &blend {
            let key = file_key(blend);
            let same = running
                .iter()
                .find(|j| j.blend_file.as_deref().map(file_key) == Some(key.clone()));
            if let Some(other) = same {
                return Err(format!(
                    "Job {} still works on {blend}. Two jobs on one file would overwrite each \
                     other's work. Wait for it with wait_for_job, or give this job a copy of the \
                     file.",
                    other.id
                ));
            }
        }
        if running.len() >= MAX_RUNNING {
            let ids: Vec<&str> = running.iter().map(|j| j.id.as_str()).collect();
            return Err(format!(
                "{MAX_RUNNING} background Blenders are running already (jobs {}). That is as many \
                 as this computer should run at once: each takes about 1 GB of memory. Wait for \
                 one with wait_for_job, then start yours.",
                ids.join(", ")
            ));
        }
        let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let dir = self.job_dir(&id);
        let job = JobFile {
            id: id.clone(),
            program: program.to_string_lossy().into_owned(),
            script: script.to_string_lossy().into_owned(),
            blend_file: blend.clone(),
            args,
            started: now_secs(),
            keeper: None,
            pid: None,
        };
        fsutil::write_json(&dir.join("job.json"), &job)
            .map_err(|e| format!("The job could not be saved: {}", e.message))?;
        let spawned = match &self.keeper {
            Keeper::Process(exe) => spawn_keeper(exe, &dir),
            #[cfg(test)]
            Keeper::Thread => {
                let dir = dir.clone();
                std::thread::spawn(move || keep(&dir));
                Ok(())
            }
        };
        drop(lock);
        if let Err(e) = spawned {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("The background Blender could not be started: {e}."));
        }

        // Until Blender runs, or could not start.
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            if let State::NotStarted(why) = self.state(&job) {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(why);
            }
            let ran = self.read(&id).is_some_and(|j| j.pid.is_some());
            if ran || dir.join("exit").exists() {
                break;
            }
            if Instant::now() >= until {
                let _ = fsutil::write_atomic(
                    &dir.join("exit"),
                    b"error: The background Blender did not start.",
                );
                return Err("The background Blender did not start.".into());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let on = blend.map_or_else(String::new, |b| {
            format!(
                " It opened {b} as saved on disk; it does not see or change what is open in the \
                 User's Blender."
            )
        });
        Ok(format!(
            "Started job {id}: a background Blender runs {}.{on} Its output goes to {}. Call \
             wait_for_job with job \"{id}\" to wait for it.",
            job.script,
            dir.join("output.log").display()
        ))
    }

    /// The end of a job's output.
    fn tail(&self, id: &str) -> String {
        let Ok(mut file) = File::open(self.job_dir(id).join("output.log")) else {
            return String::new();
        };
        let len = file.metadata().map_or(0, |m| m.len());
        let from = len.saturating_sub(TAIL_CHARS as u64 * 4);
        let mut buf = Vec::new();
        if file.seek(SeekFrom::Start(from)).is_err() || file.read_to_end(&mut buf).is_err() {
            return String::new();
        }
        let text = String::from_utf8_lossy(&buf);
        let chars: Vec<char> = text.chars().collect();
        let start = chars.len().saturating_sub(TAIL_CHARS);
        chars[start..]
            .iter()
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    /// One line about a job.
    fn line(&self, job: &JobFile) -> String {
        let state = self.state(job);
        let secs = match state {
            State::Running => now_secs(),
            _ => self.end(job).unwrap_or_else(now_secs),
        }
        .saturating_sub(job.started);
        let what = match &state {
            State::Running => format!("running for {}", took(secs)),
            State::Ended(Some(0)) => format!("finished (exit code 0) after {}", took(secs)),
            State::Ended(Some(3)) => format!(
                "failed (exit code 3: the script raised an error) after {}",
                took(secs)
            ),
            State::Ended(Some(code)) => format!("failed (exit code {code}) after {}", took(secs)),
            State::Ended(None) => format!("ended (exit code unknown) after {}", took(secs)),
            State::NotStarted(why) => format!("failed: {why}"),
        };
        format!("Job {}: {what}.", job.id)
    }

    /// `wait_for_job`.
    fn wait(&self, id: &str, secs: u64) -> Result<String, String> {
        let plain = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric());
        let Some(job) = plain.then(|| self.read(id)).flatten() else {
            return Err(format!(
                "There is no job \"{id}\". list_jobs shows the jobs there are."
            ));
        };
        let until = Instant::now() + Duration::from_secs(secs.min(MAX_WAIT_SECS));
        while self.state(&job) == State::Running {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            std::thread::sleep(left.min(Duration::from_millis(250)));
        }
        let mut text = self.line(&job);
        text.push_str(&format!("\nScript: {}", job.script));
        if let Some(blend) = &job.blend_file {
            text.push_str(&format!("\nFile: {blend}"));
        }
        let running = self.state(&job) == State::Running;
        let output = self.tail(id);
        text.push_str(match (running, output.is_empty()) {
            (true, true) => "\nNo output yet.",
            (true, false) => "\nOutput so far (the end of it):\n",
            (false, true) => "\nIt printed nothing.",
            (false, false) => "\nOutput (the end of it):\n",
        });
        text.push_str(&output);
        if running {
            text.push_str("\n\nIt is still running. Call wait_for_job again to wait longer.");
        }
        Ok(text)
    }

    /// `list_jobs`.
    fn list(&self) -> String {
        let jobs = self.all();
        if jobs.is_empty() {
            return "There are no background Blender jobs.".into();
        }
        let lines: Vec<String> = jobs
            .iter()
            .take(20)
            .map(|job| {
                let name = Path::new(&job.script)
                    .file_name()
                    .map_or_else(|| job.script.clone(), |n| n.to_string_lossy().into());
                let on = job
                    .blend_file
                    .as_ref()
                    .map_or_else(String::new, |b| format!(" on {b}"));
                format!("{} Script {name}{on}.", self.line(job))
            })
            .collect();
        lines.join("\n")
    }

    /// The answer to a `tools/call`.
    fn call(&self, name: &str, args: &Value) -> Result<String, String> {
        let text = |k: &str| args[k].as_str().filter(|s| !s.trim().is_empty());
        match name {
            "start_background_blender" => {
                let script = text("script").ok_or("Give the script: the path of a .py file.")?;
                let list = match &args["args"] {
                    Value::Null => Vec::new(),
                    Value::Array(list) => list
                        .iter()
                        .map(|v| v.as_str().map(str::to_string))
                        .collect::<Option<Vec<String>>>()
                        .ok_or("args must be a list of strings.")?,
                    _ => return Err("args must be a list of strings.".into()),
                };
                self.start(script, text("blend_file"), list)
            }
            "wait_for_job" => {
                let id =
                    text("job").ok_or("Give the job: the id start_background_blender gave.")?;
                let secs = match &args["seconds"] {
                    Value::Null => DEFAULT_WAIT_SECS,
                    v => v
                        .as_f64()
                        .ok_or("seconds must be a number from 0 to 300.")?
                        .clamp(0.0, MAX_WAIT_SECS as f64) as u64,
                };
                self.wait(id.trim(), secs)
            }
            "list_jobs" => Ok(self.list()),
            _ => Err(format!("There is no tool \"{name}\".")),
        }
    }
}

fn tools() -> Value {
    json!([
        {
            "name": "start_background_blender",
            "description": "Run a Python script in a separate Blender in the background, without \
                a window, for long work: builds, renders, exports, checks of big files. The \
                Blender the User has open is not used and does not freeze. Returns a job id at \
                once; then call wait_for_job. The job opens blend_file as saved on disk and works \
                on its own copy: let it save to another file, unless the User asked to replace \
                that one. At most 3 jobs run at once.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "script": {
                        "type": "string",
                        "description": "Full path of the .py file to run. In it, the values of \
                            args are in sys.argv after \"--\"."
                    },
                    "blend_file": {
                        "type": "string",
                        "description": "Full path of a .blend file to open first. Optional."
                    },
                    "args": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Values for the script. Optional."
                    }
                },
                "required": ["script"],
                "additionalProperties": false
            }
        },
        {
            "name": "wait_for_job",
            "description": "Wait for a background Blender job until it ends or the seconds are \
                up, then tell whether it is running, finished or failed, its exit code, how long \
                it ran and the end of its output. Waiting happens here, not in Blender. Call it \
                again while the job still runs. seconds 0 only looks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job": {"type": "string", "description": "The job id."},
                    "seconds": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": MAX_WAIT_SECS,
                        "description": "Longest wait. Default 120."
                    }
                },
                "required": ["job"],
                "additionalProperties": false
            }
        },
        {
            "name": "list_jobs",
            "description": "List the background Blender jobs, running and recent, of all bots.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
        }
    ])
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// The answer to one message, `None` for a notification.
fn handle(jobs: &Jobs, msg: &Value) -> Option<Value> {
    if !msg.is_object() {
        return Some(error(Value::Null, -32600, "Invalid Request"));
    }
    // Notifications, and answers to requests, which this server never sends.
    let id = msg.get("id").filter(|id| !id.is_null())?.clone();
    let Some(method) = msg["method"].as_str() else {
        return Some(error(id, -32600, "Invalid Request"));
    };
    let params = &msg["params"];
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION")},
            "instructions": "Runs long Blender work in a Blender of its own, so the Blender the \
                User has open does not freeze: start_background_blender, then wait_for_job."
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default();
            let (text, failed) = match jobs.call(name, &params["arguments"]) {
                Ok(text) => (text, false),
                Err(text) => (text, true),
            };
            json!({"content": [{"type": "text", "text": text}], "isError": failed})
        }
        _ => return Some(error(id, -32601, &format!("Method not found: {method}"))),
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

/// Answer the messages of `input` on `out` until `input` ends. Tool calls run
/// on threads of their own, so a long wait does not hold up a ping.
fn serve(jobs: Arc<Jobs>, input: impl BufRead, out: Arc<Mutex<dyn Write + Send>>) {
    let send = move |out: &Mutex<dyn Write + Send>, reply: Value| {
        let mut out = out.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = writeln!(out, "{reply}");
        let _ = out.flush();
    };
    let mut calls = Vec::new();
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(msg) => msg,
            Err(_) => {
                send(&out, error(Value::Null, -32700, "Parse error"));
                continue;
            }
        };
        if msg["method"] == "tools/call" {
            let (jobs, out) = (Arc::clone(&jobs), Arc::clone(&out));
            calls.push(std::thread::spawn(move || {
                if let Some(reply) = handle(&jobs, &msg) {
                    send(&out, reply);
                }
            }));
        } else if let Some(reply) = handle(&jobs, &msg) {
            send(&out, reply);
        }
        calls.retain(|c: &std::thread::JoinHandle<()>| !c.is_finished());
    }
    for call in calls {
        let _ = call.join();
    }
}

/// `agentdeck --jobs-mcp`: serve on stdin and stdout, the jobs in `dir`.
pub fn run_server(dir: PathBuf) -> i32 {
    let Ok(exe) = std::env::current_exe() else {
        return 1;
    };
    let jobs = Arc::new(Jobs::new(dir, exe));
    jobs.clean();
    let out: Arc<Mutex<dyn Write + Send>> = Arc::new(Mutex::new(std::io::stdout()));
    serve(jobs, std::io::stdin().lock(), out);
    0
}

/// Start `<exe> --jobs-keep <dir>` on its own: no window, and none of this
/// process's handles, which can be the pipes of the bot's agent.
#[cfg(windows)]
fn spawn_keeper(exe: &Path, dir: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CreateProcessW,
        PROCESS_INFORMATION, STARTUPINFOW,
    };
    let wide = |s: &std::ffi::OsStr| -> Vec<u16> { s.encode_wide().chain([0]).collect() };
    // Windows paths cannot hold `"`, and neither ends with `\`.
    let line = format!("\"{}\" --jobs-keep \"{}\"", exe.display(), dir.display());
    let app = wide(exe.as_os_str());
    let base = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
    let mut last = std::io::Error::other("not started");
    // Out of the job object of the agent, if there is one that allows it, so
    // that the job may outlive the turn.
    for flags in [base | CREATE_BREAKAWAY_FROM_JOB, base] {
        let mut line = wide(std::ffi::OsStr::new(&line));
        // SAFETY: plain structs that are valid zeroed; `cb` is set below.
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        // SAFETY: as above.
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the strings are NUL-terminated and outlive the call; the
        // command line buffer is writable as CreateProcessW requires; no
        // handles are inherited.
        let ok = unsafe {
            CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                flags,
                std::ptr::null(),
                std::ptr::null(),
                &si,
                &mut pi,
            )
        };
        if ok != 0 {
            // SAFETY: handles returned by CreateProcessW, closed once.
            unsafe {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
            }
            return Ok(());
        }
        last = std::io::Error::last_os_error();
    }
    Err(last)
}

#[cfg(not(windows))]
fn spawn_keeper(exe: &Path, dir: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    let mut child = Command::new(exe)
        .arg("--jobs-keep")
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    // Reaped, so that it does not look alive after it ended.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// `agentdeck --jobs-keep <dir>`: run the job in `dir` and write its exit
/// code when it ends.
pub fn keep(dir: &Path) -> i32 {
    let file = dir.join("job.json");
    let Ok(Some(mut job)) = fsutil::read_json::<JobFile>(&file) else {
        return 1;
    };
    let fail = |why: String| {
        let _ = fsutil::write_atomic(&dir.join("exit"), format!("error: {why}").as_bytes());
        1
    };
    let log = match File::create(dir.join("output.log")) {
        Ok(log) => log,
        Err(e) => return fail(format!("Its output file could not be made: {e}.")),
    };
    let Ok(log2) = log.try_clone() else {
        return fail("Its output file could not be opened twice.".into());
    };
    let script = Path::new(&job.script);
    let mut cmd = Command::new(&job.program);
    cmd.arg("-b");
    if let Some(blend) = &job.blend_file {
        cmd.arg(blend);
    }
    cmd.args(["--python-exit-code", "3", "--python"])
        .arg(script)
        .arg("--")
        .args(&job.args)
        .current_dir(script.parent().unwrap_or(Path::new(".")))
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(log2);
    no_window(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            return fail(format!(
                "Blender ({}) could not be started: {e}. Tell the User.",
                job.program
            ));
        }
    };
    job.keeper = Some(std::process::id());
    job.pid = Some(child.id());
    let _ = fsutil::write_json(&file, &job);
    let code = match child.wait() {
        Ok(status) => status
            .code()
            .map_or_else(|| "killed".into(), |c| c.to_string()),
        Err(_) => "unknown".into(),
    };
    let _ = fsutil::write_atomic(&dir.join("exit"), code.as_bytes());
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::testutil::TempDir;

    struct Fixture {
        tmp: TempDir,
        jobs: Arc<Jobs>,
    }

    /// A fake Blender that prints its arguments, takes `secs` and ends with
    /// `code`.
    fn fake(dir: &Path, name: &str, secs: u32, code: i32) -> PathBuf {
        if cfg!(windows) {
            let path = dir.join(format!("{name}.cmd"));
            let text = format!(
                "@echo off\r\necho fake blender %*\r\nping -n {} 127.0.0.1 >nul\r\n\
                 echo done\r\nexit /b {code}\r\n",
                secs + 1
            );
            std::fs::write(&path, text).unwrap();
            path
        } else {
            let path = dir.join(name);
            let text = format!(
                "#!/bin/sh\necho fake blender \"$@\"\nsleep {secs}\necho done\nexit {code}\n"
            );
            std::fs::write(&path, text).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            path
        }
    }

    impl Fixture {
        fn new(secs: u32, code: i32) -> Self {
            let tmp = TempDir::new();
            let blender = fake(tmp.path(), "blender", secs, code);
            std::fs::write(tmp.path().join("build.py"), "print('hi')\n").unwrap();
            std::fs::write(tmp.path().join("Scene.blend"), "x").unwrap();
            let jobs = Arc::new(Jobs {
                dir: tmp.path().join("jobs"),
                keeper: Keeper::Thread,
                blender: Some(blender),
            });
            Self { tmp, jobs }
        }

        fn path(&self, name: &str) -> String {
            self.tmp.path().join(name).to_string_lossy().into_owned()
        }

        fn call(&self, name: &str, args: Value) -> (String, bool) {
            let msg = json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                "params": {"name": name, "arguments": args}});
            let reply = handle(&self.jobs, &msg).unwrap();
            let result = &reply["result"];
            let text = result["content"][0]["text"].as_str().unwrap().to_string();
            (text, result["isError"].as_bool().unwrap())
        }

        fn start(&self, blend: Option<&str>) -> Result<String, String> {
            let mut args = json!({"script": self.path("build.py"), "args": ["a b", "c"]});
            if let Some(blend) = blend {
                args["blend_file"] = blend.into();
            }
            let (text, failed) = self.call("start_background_blender", args);
            if failed {
                return Err(text);
            }
            let id = text.split_whitespace().nth(2).unwrap();
            Ok(id.trim_end_matches(':').to_string())
        }
    }

    fn request(method: &str, params: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    }

    #[test]
    fn speaks_mcp() {
        let f = Fixture::new(0, 0);
        let init = |params| handle(&f.jobs, &request("initialize", params)).unwrap();
        let r = init(json!({"protocolVersion": "2025-03-26", "capabilities": {}}));
        assert_eq!(r["id"], 1);
        assert_eq!(r["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(r["result"]["serverInfo"]["name"], "huddle");
        assert_eq!(r["result"]["capabilities"], json!({"tools": {}}));
        assert_eq!(init(json!({}))["result"]["protocolVersion"], PROTOCOL);

        let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        assert!(handle(&f.jobs, &note).is_none());
        let ping = handle(&f.jobs, &request("ping", Value::Null)).unwrap();
        assert_eq!(ping["result"], json!({}));
        let list = handle(&f.jobs, &request("tools/list", json!({}))).unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            ["start_background_blender", "wait_for_job", "list_jobs"]
        );
        let unknown = handle(&f.jobs, &request("resources/list", json!({}))).unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
        assert_eq!(unknown["id"], 1);

        let (text, failed) = f.call("paint", json!({}));
        assert!(failed && text.contains("no tool"), "{text}");
        let (text, failed) = f.call("wait_for_job", json!({"job": "../x"}));
        assert!(failed && text.contains("no job"), "{text}");
        let (text, failed) = f.call("start_background_blender", json!({"script": 5}));
        assert!(failed && text.contains("Give the script"), "{text}");
    }

    #[test]
    fn serves_lines_and_answers_bad_ones() {
        let f = Fixture::new(0, 0);
        let input = [
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "not json",
            "",
            r#"{"jsonrpc":"2.0","id":"b","method":"tools/call","params":{"name":"list_jobs"}}"#,
        ]
        .join("\n");
        let out = Arc::new(Mutex::new(Vec::<u8>::new()));
        serve(Arc::clone(&f.jobs), input.as_bytes(), out.clone());
        let text = String::from_utf8(out.lock().unwrap().clone()).unwrap();
        let replies: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(replies.len(), 3, "{text}");
        assert_eq!(replies[0]["result"]["serverInfo"]["name"], "huddle");
        assert_eq!(replies[1]["error"]["code"], -32700);
        assert_eq!(replies[2]["id"], "b");
        let listed = replies[2]["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(listed, "There are no background Blender jobs.");
    }

    #[test]
    fn runs_a_job_and_waits_for_it() {
        let f = Fixture::new(1, 0);
        let id = f.start(Some(&f.path("Scene.blend"))).unwrap();
        let (text, failed) = f.call("wait_for_job", json!({"job": id, "seconds": 0}));
        assert!(!failed && text.contains("running for"), "{text}");
        let (text, failed) = f.call("wait_for_job", json!({"job": id, "seconds": 60}));
        assert!(!failed, "{text}");
        assert!(text.contains("finished (exit code 0)"), "{text}");
        assert!(text.contains("fake blender -b"), "{text}");
        assert!(text.contains("--python-exit-code 3 --python"), "{text}");
        assert!(
            text.contains("Scene.blend") && text.contains("done"),
            "{text}"
        );
        let dir = f.jobs.job_dir(&id);
        let job = f.jobs.read(&id).unwrap();
        assert!(job.pid.is_some() && job.keeper.is_some());
        assert_eq!(std::fs::read_to_string(dir.join("exit")).unwrap(), "0");
        let (list, _) = f.call("list_jobs", json!({}));
        assert!(list.starts_with(&format!("Job {id}: finished")), "{list}");
        assert!(list.contains("Script build.py on "), "{list}");
    }

    #[test]
    fn tells_a_failed_script() {
        let f = Fixture::new(0, 3);
        let id = f.start(None).unwrap();
        let (text, _) = f.call("wait_for_job", json!({"job": id}));
        assert!(
            text.contains("exit code 3: the script raised an error"),
            "{text}"
        );
    }

    #[test]
    fn keeps_to_the_limits() {
        let f = Fixture::new(2, 0);
        let missing = f.start(Some(&f.path("nope.blend"))).unwrap_err();
        assert!(missing.contains("no .blend file"), "{missing}");
        let (text, failed) = f.call(
            "start_background_blender",
            json!({"script": f.path("nope.py")}),
        );
        assert!(failed && text.contains("no script"), "{text}");

        let blend = f.path("Scene.blend");
        let first = f.start(Some(&blend)).unwrap();
        // The same file, written another way.
        let other = if cfg!(windows) {
            blend.to_uppercase().replace('\\', "/")
        } else {
            blend.clone()
        };
        let same = f.start(Some(&other)).unwrap_err();
        assert!(
            same.contains(&format!("Job {first} still works on")),
            "{same}"
        );
        let more = [f.start(None).unwrap(), f.start(None).unwrap()];
        let full = f.start(None).unwrap_err();
        assert!(full.contains("3 background Blenders are running"), "{full}");
        assert!(more.iter().all(|id| full.contains(id)), "{full}");

        for id in more.iter().chain([&first]) {
            let (text, _) = f.call("wait_for_job", json!({"job": id, "seconds": 60}));
            assert!(text.contains("finished"), "{text}");
        }
        assert!(f.start(Some(&blend)).is_ok());
    }

    #[test]
    fn a_job_whose_keeper_died_ended() {
        let f = Fixture::new(0, 0);
        let mut gone = if cfg!(windows) {
            Command::new("cmd").args(["/c", "exit"]).spawn().unwrap()
        } else {
            Command::new("true").spawn().unwrap()
        };
        let pid = gone.id();
        gone.wait().unwrap();
        let job = JobFile {
            id: "dead0001".into(),
            program: "blender".into(),
            script: f.path("build.py"),
            blend_file: None,
            args: Vec::new(),
            started: now_secs() - 90,
            keeper: Some(pid),
            pid: Some(pid),
        };
        let dir = f.jobs.job_dir(&job.id);
        fsutil::write_json(&dir.join("job.json"), &job).unwrap();
        let (text, _) = f.call("wait_for_job", json!({"job": "dead0001"}));
        assert!(text.contains("ended (exit code unknown)"), "{text}");
        assert!(text.contains("It printed nothing."), "{text}");

        // Old jobs go, running ones stay.
        let old = JobFile {
            started: now_secs() - KEEP_SECS - 10,
            ..job.clone()
        };
        fsutil::write_json(&dir.join("job.json"), &old).unwrap();
        let running = JobFile {
            id: "live0001".into(),
            keeper: Some(std::process::id()),
            started: now_secs() - 10,
            ..job
        };
        let live = f.jobs.job_dir(&running.id);
        fsutil::write_json(&live.join("job.json"), &running).unwrap();
        f.jobs.clean();
        assert!(!dir.exists() && live.exists());
    }

    #[test]
    fn says_how_long() {
        assert_eq!(took(5), "5 s");
        assert_eq!(took(65), "1 min 5 s");
        assert_eq!(took(3 * 3600 + 120), "3 h 2 min");
    }
}
