//! The task list of a group.
//!
//! Bots plan and report in a `<tasks>` block at the end of a reply, which is
//! taken out of the message ([`split`]). A task starts when the tasks it
//! comes after are done: the engine then gives its bot a turn.

use serde::{Deserialize, Serialize};

const MAX_TASKS: usize = 50;
const MAX_TITLE_CHARS: usize = 300;
/// Most pictures kept with a task, the newest ones.
const MAX_IMAGES: usize = 8;
const OPEN: &str = "<tasks>";
const CLOSE: &str = "</tasks>";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskState {
    Todo,
    Doing,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: u32,
    pub title: String,
    pub bot_id: Option<String>,
    /// Tasks that have to be done first.
    pub after: Vec<u32>,
    pub state: TaskState,
    /// Names of the pictures its bot made while it worked on it.
    #[serde(default)]
    pub images: Vec<String>,
    /// The user looked at the result and likes it.
    #[serde(default)]
    pub approved: bool,
    /// Its bot was told once to show a picture before it is done.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub nudged: bool,
}

impl Task {
    pub fn new(id: u32, title: &str, bot_id: Option<String>, after: Vec<u32>) -> Self {
        Self {
            id,
            title: title.trim().chars().take(MAX_TITLE_CHARS).collect(),
            bot_id,
            after,
            state: TaskState::Todo,
            images: Vec::new(),
            approved: false,
            nudged: false,
        }
    }

    /// Open it again.
    pub fn reopen(&mut self) {
        self.state = TaskState::Todo;
        self.approved = false;
        self.nudged = false;
    }
}

/// A change of the list by the user.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TaskChange {
    Add {
        title: String,
        bot_id: Option<String>,
        #[serde(default)]
        after: Vec<u32>,
    },
    Set {
        task_id: u32,
        state: TaskState,
    },
    Approve {
        task_id: u32,
    },
    /// Open it again and tell its bot what to change.
    Redo {
        task_id: u32,
        text: String,
    },
    Remove {
        task_id: u32,
    },
}

/// One line of a `<tasks>` block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Order {
    Add {
        id: Option<u32>,
        bot_id: Option<String>,
        after: Vec<u32>,
        title: String,
    },
    Done {
        id: u32,
        no_picture: bool,
    },
    Open(u32),
    Drop(u32),
}

/// Take the `<tasks>` blocks out of a reply.
pub fn split(text: &str, bots: &[(String, String)]) -> (String, Vec<Order>) {
    let mut kept = Vec::new();
    let mut orders = Vec::new();
    let mut inside = false;
    for line in text.lines() {
        match line.trim() {
            OPEN => inside = true,
            CLOSE if inside => inside = false,
            t if inside => orders.extend(order(t, bots)),
            _ => kept.push(line),
        }
    }
    (kept.join("\n").trim().to_string(), orders)
}

/// A reply that is still being written, without its (unfinished) block.
pub fn hide(text: &str) -> &str {
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let t = line.trim();
        let last = at + line.len() == text.len();
        if t == OPEN || (last && !t.is_empty() && OPEN.starts_with(t)) {
            return text[..at].trim_end();
        }
        at += line.len();
    }
    text
}

fn numbers(text: &str) -> Vec<u32> {
    text.split(|c: char| !c.is_ascii_digit())
        .filter_map(|n| n.parse().ok())
        .collect()
}

fn order(line: &str, bots: &[(String, String)]) -> Option<Order> {
    let line = line.trim_start_matches(['-', '*', ' ']);
    let (word, rest) = line.split_once([' ', ':']).unwrap_or((line, ""));
    match word.to_lowercase().as_str() {
        "add" => {
            // `add 2 @Name after 1: what to do`
            let (head, title) = line[word.len()..].split_once(':')?;
            let title = title.trim();
            let (head, after) = match head.to_lowercase().find(" after ") {
                Some(i) if head.is_char_boundary(i) => (&head[..i], numbers(&head[i..])),
                _ => (head, Vec::new()),
            };
            (!title.is_empty()).then(|| Order::Add {
                id: head.split_whitespace().next().and_then(|n| n.parse().ok()),
                bot_id: super::chat::mentions(head, bots).into_iter().next(),
                after,
                title: title.to_string(),
            })
        }
        "done" => Some(Order::Done {
            id: *numbers(rest).first()?,
            no_picture: rest.to_lowercase().contains("no picture"),
        }),
        "open" => Some(Order::Open(*numbers(rest).first()?)),
        "drop" => Some(Order::Drop(*numbers(rest).first()?)),
        _ => None,
    }
}

/// Its turn has come: it waits for no other task.
fn is_ready(tasks: &[Task], task: &Task) -> bool {
    let open = |id: &u32| {
        tasks
            .iter()
            .any(|t| t.id == *id && t.state != TaskState::Done)
    };
    task.state == TaskState::Todo && !task.after.iter().any(open)
}

/// Ids of the tasks that can start now.
pub fn ready(tasks: &[Task]) -> Vec<u32> {
    tasks
        .iter()
        .filter(|t| is_ready(tasks, t))
        .map(|t| t.id)
        .collect()
}

/// The bots of the tasks that can start now and are not in `before`.
pub fn woken(tasks: &[Task], before: &[u32]) -> Vec<String> {
    tasks
        .iter()
        .filter(|t| !before.contains(&t.id) && is_ready(tasks, t))
        .filter_map(|t| t.bot_id.clone())
        .collect()
}

pub fn all_done(tasks: &[Task]) -> bool {
    !tasks.is_empty() && tasks.iter().all(|t| t.state == TaskState::Done)
}

/// A bot's turn starts: its next task is in work now. Returns whether the
/// list changed.
pub fn begin(tasks: &mut [Task], bot: &str) -> bool {
    let mine = |t: &Task| t.bot_id.as_deref() == Some(bot);
    if tasks.iter().any(|t| mine(t) && t.state == TaskState::Doing) {
        return false;
    }
    let next = tasks.iter().position(|t| mine(t) && is_ready(tasks, t));
    if let Some(i) = next {
        tasks[i].state = TaskState::Doing;
    }
    next.is_some()
}

/// A number for a new task, or `None` when there are too many.
pub fn next_id(tasks: &[Task]) -> Option<u32> {
    (tasks.len() < MAX_TASKS).then(|| tasks.iter().map(|t| t.id).max().unwrap_or(0) + 1)
}

pub fn remove(tasks: &mut Vec<Task>, id: u32) {
    tasks.retain(|t| t.id != id);
    for t in tasks {
        t.after.retain(|a| *a != id);
    }
}

/// What a bot reported at the end of its turn.
pub struct Report<'a> {
    pub bot: &'a str,
    /// The first bot of the group, which may change every task.
    pub main: bool,
    pub orders: Vec<Order>,
    /// Pictures of this turn.
    pub images: &'a [String],
    /// It can make pictures, so it has to show one.
    pub must_show: bool,
}

/// Returns the bots to give a turn because of it.
pub fn apply(tasks: &mut Vec<Task>, report: Report) -> Vec<String> {
    let before = ready(tasks);
    let mut wake = Vec::new();
    let mut finished = false;
    let mine = |t: &Task| t.bot_id.as_deref() == Some(report.bot);
    if let Some(t) = tasks
        .iter_mut()
        .find(|t| mine(t) && t.state == TaskState::Doing)
    {
        for name in report.images {
            t.images.retain(|n| n != name);
            t.images.push(name.clone());
        }
        let extra = t.images.len().saturating_sub(MAX_IMAGES);
        t.images.drain(..extra);
    }
    // A number that was taken stands for the new one in the rest of the block.
    let mut renamed: Vec<(u32, u32)> = Vec::new();
    let real = |renamed: &[(u32, u32)], id: u32| {
        renamed
            .iter()
            .rev()
            .find(|(from, _)| *from == id)
            .map_or(id, |(_, to)| *to)
    };
    for order in report.orders {
        match order {
            Order::Add {
                id,
                bot_id,
                after,
                title,
            } => {
                let Some(free) = next_id(tasks) else { continue };
                let new = id
                    .filter(|n| *n < 1000 && tasks.iter().all(|t| t.id != *n))
                    .unwrap_or(free);
                if let Some(id) = id {
                    renamed.push((id, new));
                }
                let mut after: Vec<u32> = after.iter().map(|a| real(&renamed, *a)).collect();
                // Never on itself or on one that does not exist.
                after.retain(|a| *a != new && tasks.iter().any(|t| t.id == *a));
                tasks.push(Task::new(new, &title, bot_id, after));
            }
            Order::Done { id, no_picture } => {
                let id = real(&renamed, id);
                let Some(t) = tasks.iter_mut().find(|t| t.id == id) else {
                    continue;
                };
                if !(mine(t) || report.main || t.bot_id.is_none()) || t.state == TaskState::Done {
                    continue;
                }
                let shown = no_picture || t.nudged || !t.images.is_empty();
                if mine(t) && report.must_show && !shown {
                    t.nudged = true;
                    wake.push(report.bot.to_string());
                    continue;
                }
                t.state = TaskState::Done;
                finished |= mine(t);
            }
            Order::Open(id) => {
                let id = real(&renamed, id);
                if let Some(t) = tasks.iter_mut().find(|t| t.id == id)
                    && t.state == TaskState::Done
                {
                    t.reopen();
                }
            }
            Order::Drop(id) if report.main => remove(tasks, real(&renamed, id)),
            Order::Drop(_) => {}
        }
    }
    wake.extend(woken(tasks, &before));
    let more = |t: &Task| mine(t) && is_ready(tasks, t);
    if finished && tasks.iter().any(more) {
        wake.push(report.bot.to_string());
    }
    wake
}

/// The list as a bot reads it. Empty when there is nothing left to do.
/// What `bot` is told about the task list. `main`: it is the first bot of the
/// group, which may close the tasks of others.
pub fn prompt(tasks: &[Task], bot: &str, bots: &[(String, String)], main: bool) -> String {
    if tasks.is_empty() || all_done(tasks) {
        return String::new();
    }
    let mut s = String::from("The task list now:\n");
    for t in tasks {
        let state = match t.state {
            TaskState::Todo => "to do",
            TaskState::Doing => "in work",
            TaskState::Done => "done",
        };
        let who = t
            .bot_id
            .as_ref()
            .and_then(|id| bots.iter().find(|(b, _)| b == id))
            .map_or("nobody", |(_, name)| name);
        let title = t.title.replace(['\n', '<'], " ");
        s.push_str(&format!("{}. [{state}] {who}: {title}", t.id));
        if !t.after.is_empty() {
            let after: Vec<String> = t.after.iter().map(u32::to_string).collect();
            s.push_str(&format!(" (after {})", after.join(", ")));
        }
        s.push('\n');
    }
    let mine = tasks
        .iter()
        .find(|t| t.bot_id.as_deref() == Some(bot) && t.state == TaskState::Doing);
    if let Some(t) = mine {
        s.push_str(&format!("Your task now: {}.", t.id));
        if t.nudged {
            s.push_str(&format!(
                " You said it is done, but showed no picture of it. Show one, or write \
                 \"done {} no picture: why\".",
                t.id
            ));
        }
        // Said every turn: a bot that only says "done" in words leaves the
        // task "in work", and the next bot never starts.
        s.push_str(&format!(
            " When it is finished, end your reply with this block. Saying it in words is not \
             enough: without the block the list keeps it \"in work\" and the next bot waits.\n\
             <tasks>\ndone {}\n</tasks>\n",
            t.id
        ));
    } else if main {
        let others = tasks
            .iter()
            .any(|t| t.state == TaskState::Doing && t.bot_id.as_deref() != Some(bot));
        if others {
            s.push_str(
                "You are the first bot: when a bot said its task is finished but the list still \
                 has it \"in work\", close it for it with \"done\" and the number in a <tasks> block.",
            );
        }
    }
    s.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bots() -> Vec<(String, String)> {
        [("m", "Modeling"), ("t", "Texture")]
            .map(|(a, b)| (a.into(), b.into()))
            .to_vec()
    }

    fn report<'a>(bot: &'a str, text: &str, images: &'a [String], must_show: bool) -> Report<'a> {
        Report {
            bot,
            main: bot == "s",
            orders: split(text, &bots()).1,
            images,
            must_show,
        }
    }

    const PLAN: &str = "Plan:\n<tasks>\nadd 1 @Modeling: Build: the walls\n- add 2 @Texture after 1: Paint\nadd 3: Nobody's\nhuh\n</tasks>\nGo!";

    #[test]
    fn blocks_are_taken_out() {
        let (text, orders) = split(PLAN, &bots());
        assert_eq!(text, "Plan:\nGo!");
        assert_eq!(orders.len(), 3);
        assert_eq!(
            orders[1],
            Order::Add {
                id: Some(2),
                bot_id: Some("t".into()),
                after: vec![1],
                title: "Paint".into()
            }
        );
        let one = |t: &str| split(&format!("<tasks>\n{t}"), &bots()).1;
        assert_eq!(
            one("done 4"),
            [Order::Done {
                id: 4,
                no_picture: false
            }]
        );
        assert_eq!(
            one("Done: 4 (no picture)"),
            [Order::Done {
                id: 4,
                no_picture: true
            }]
        );
        assert_eq!(one("drop #2"), [Order::Drop(2)]);
        assert_eq!(split("say <tasks> here", &bots()).0, "say <tasks> here");
    }

    #[test]
    fn an_unfinished_block_is_hidden() {
        assert_eq!(hide("Hi\n<tasks>\nadd 1"), "Hi");
        assert_eq!(hide("Hi\n\n<ta"), "Hi");
        assert_eq!(hide("<tasks>"), "");
        assert_eq!(hide("a <tasks> b"), "a <tasks> b");
        assert_eq!(hide("Hi\n<table>\nx"), "Hi\n<table>\nx");
    }

    #[test]
    fn tasks_run_in_order() {
        let mut tasks = Vec::new();
        let wake = apply(&mut tasks, report("s", PLAN, &[], false));
        assert_eq!(wake, ["m"]);
        assert!(begin(&mut tasks, "m") && !begin(&mut tasks, "m") && !begin(&mut tasks, "t"));
        let mine = prompt(&tasks, "m", &bots(), false);
        assert!(mine.contains("Your task now: 1."));
        assert!(mine.contains("<tasks>\ndone 1\n</tasks>"), "{mine}");
        assert!(prompt(&tasks, "s", &bots(), true).contains("You are the first bot"));
        assert!(!prompt(&tasks, "t", &bots(), false).contains("first bot"));
        assert!(
            prompt(&tasks, "t", &bots(), false).contains("2. [to do] Texture: Paint (after 1)")
        );
        // A bot cannot finish the task of another.
        let done = "<tasks>\ndone 1\n</tasks>";
        assert!(apply(&mut tasks, report("t", done, &[], false)).is_empty());
        assert_eq!(apply(&mut tasks, report("m", done, &[], false)), ["t"]);
        assert_eq!(tasks[0].state, TaskState::Done);
    }

    #[test]
    fn a_picture_has_to_be_shown() {
        let mut tasks = vec![Task::new(1, "x", Some("m".into()), vec![])];
        begin(&mut tasks, "m");
        let done = "<tasks>\ndone 1\n</tasks>";
        assert_eq!(apply(&mut tasks, report("m", done, &[], true)), ["m"]);
        assert_eq!(tasks[0].state, TaskState::Doing);
        assert!(prompt(&tasks, "m", &bots(), false).contains("showed no picture"));
        let shot = ["a.png".to_string()];
        assert!(apply(&mut tasks, report("m", done, &shot, true)).is_empty());
        assert!(all_done(&tasks) && tasks[0].images == shot);
        assert_eq!(prompt(&tasks, "m", &bots(), false), "");
        // Or it says that there is none.
        tasks[0].reopen();
        tasks[0].images.clear();
        begin(&mut tasks, "m");
        let none = "<tasks>\ndone 1 no picture: it is a script\n</tasks>";
        apply(&mut tasks, report("m", none, &[], true));
        assert!(all_done(&tasks));
    }

    #[test]
    fn taken_numbers_get_a_new_one() {
        let mut tasks = vec![Task::new(1, "old", None, vec![])];
        let plan = "<tasks>\nadd 1 @Modeling: a\nadd 2 @Texture after 1, 9: b\n</tasks>";
        apply(&mut tasks, report("s", plan, &[], false));
        let ids: Vec<(u32, &[u32])> = tasks.iter().map(|t| (t.id, &*t.after)).collect();
        assert_eq!(ids, [(1, &[][..]), (2, &[][..]), (3, &[2][..])]);
        remove(&mut tasks, 2);
        assert!(tasks[1].after.is_empty());
    }
}
