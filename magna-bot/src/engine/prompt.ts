import readline from "readline";

// Holds the shared readline interface so all prompt helpers consume the same input stream.
let rl: readline.Interface | null = null;
// Prevents an intentional close from being treated as unexpected end-of-input.
let shuttingDown = false;

// Lines are queued as they arrive rather than read via rl.question(), which
// only captures the *next* line emitted after it is called. A piped stdin emits
// every line at once, so anything not currently being awaited would be dropped
// and the wizard would stall on question two.
const queue: string[] = [];

// Stores the resolver for the one line currently being awaited, if any.
let waiter: ((line: string) => void) | null = null;

// Terminal mode only when stdin really is a TTY. Forcing it on makes readline
// treat a redirected stdin as raw keystrokes — the whole buffer echoes at once.
const isTty = Boolean(process.stdin.isTTY);

// Creates the shared readline interface on first use and routes incoming lines
// either to the active read or into the queue for a later prompt.
function getRl(): readline.Interface {
  if (!rl) {
    // Configure terminal behavior based on whether stdin is interactive.
    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: isTty,
    });
    // Deliver a new line to the waiting reader; otherwise preserve it in order.
    rl.on("line", (line) => {
      if (waiter) {
        // Clear the waiter before resolving so the next line is queued or
        // delivered to a subsequent read rather than the completed one.
        const resolve = waiter;
        waiter = null;
        resolve(line);
      } else {
        queue.push(line);
      }
    });
    // Abort if input closes while a prompt is waiting, unless closure was requested.
    rl.on("close", () => {
      if (waiter && !shuttingDown) {
        console.log("Input losed, aborting \n");
        process.exit(130);
      }
    });
  }
  return rl;
}

// Closes the shared prompt interface and marks that shutdown as intentional.
export function closePrompts(): void {
  shuttingDown = true;
  if (rl) {
    rl.close();
    rl = null;
  }
}

// Reads one line, consuming a previously queued line immediately when available.
function readAline(): Promise<string> {
  getRl();
  const queued = queue.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  // No line is ready, so save the resolver until readline emits one.
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

// Displays a prompt, reads and trims its response, and returns the fallback
// when the user submits an empty answer. Non-interactive input is echoed manually.
export async function ask(prompt: string, fallback = ""): Promise<string> {
  process.stdout.write(prompt);
  const answer = (await readAline()).trim();
  if (!isTty) process.stdout.write(`${answer}\n`);
  return answer.length > 0 ? answer : fallback;
}

// Reads a response without displaying typed characters in an interactive terminal.
// Redirected input cannot be masked, so it is read normally and followed by a newline.
export async function askHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (!isTty) {
    const answer = await readAline();
    process.stdout.write("\n");
    return answer.trim();
  }
  // readline uses this output hook to echo input; temporarily suppress it.
  const r = getRl() as unknown as {
    _writetoOutput?: ((s: string) => void) | undefined;
  };
  const original = r._writetoOutput;
  r._writetoOutput = () => {};
  try {
    return (await readAline()).trim();
  } finally {
    // Restore normal terminal echo even if reading the answer fails.
    r._writetoOutput = original;
    process.stdout.write("\n");
  }
}

// Repeatedly prompts until the response is a finite number within the supplied bounds.
export async function askNumber(
  question: string,
  fallback: number,
  options: { minimum?: number; maximum?: number },
): Promise<number> {
  const { minimum = -Infinity, maximum = Infinity } = options;
  for (;;) {
    const raw = await ask(question, String(fallback));
    const n = Number(raw);
    if (Number.isFinite(n) && n >= minimum && n <= maximum) return n;
    console.log(`wrong input, should be between ${minimum} & ${maximum}`);
  }
}

// Text-specific alias for the standard prompt helper.
export async function askText(question: string, fallback = "") {
  return ask(question, fallback);
}
