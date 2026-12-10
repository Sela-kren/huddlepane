/** Tiny ANSI helpers for the development mock's fake terminal output. */
export const ESC = '\x1b[';
export const reset = `${ESC}0m`;

const wrap = (open: string) => (text: string) => `${ESC}${open}m${text}${reset}`;

export const bold = wrap('1');
export const dim = wrap('2');
export const italic = wrap('3');
export const red = wrap('31');
export const green = wrap('32');
export const yellow = wrap('33');
export const blue = wrap('34');
export const magenta = wrap('35');
export const cyan = wrap('36');
export const gray = wrap('90');
export const brightRed = wrap('91');
export const brightGreen = wrap('92');
export const brightYellow = wrap('93');
export const brightBlue = wrap('94');
export const brightCyan = wrap('96');
export const orange = wrap('38;5;209');
export const delLine = wrap('38;5;224;48;5;52');
export const addLine = wrap('38;5;194;48;5;22');

/** Convert `\n` to `\r\n` so the text renders correctly in a raw terminal. */
export const crlf = (text: string) => text.replace(/\r?\n/g, '\r\n');
