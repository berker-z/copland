//! A runtime's output as it streams (COPL-279): Claude Code's `--output-format stream-json
//! --verbose` and Codex's `exec --json`, one JSON event a line. The runner hands each line to
//! `Reader::read`, which says what it means: a step (a tool call, as the tool and what it worked
//! on, never its output or a file's contents), the model's text, a line the runtime said about
//! itself (an error, a usage limit), or the final result with its usage (`usage::read_line`, as
//! for `--output-format json`). The runner writes the run log from that, one line per step, and
//! sends the steps to Copland with what the run has cost so far (`POST /api/runs/:id/steps`).
//! Anything that isn't one of these events (a plain runtime, an older `json` command) goes to the
//! log as it is.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Serialize;
use serde_json::Value;

use crate::usage::{self, Usage};

/// How long a step's tool name may be, as Copland takes it (`STEP_TOOL_MAX` in `src/domain/runs.ts`).
pub const TOOL_MAX: usize = 60;
/// How long a target is cut to (`STEP_TARGET_MAX`): a path, a command's first words.
pub const TARGET_MAX: usize = 80;
/// The most words of a command a step names.
const COMMAND_WORDS: usize = 4;

/// One step of a run: the tool and what it worked on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub tool: String,
    pub target: Option<String>,
    pub at: SystemTime,
}

impl Step {
    /// "edit src/x.ts": the step in a line, as Copland's `stepLine` says it.
    pub fn line(&self) -> String {
        match &self.target {
            Some(t) => format!("{} {t}", self.tool),
            None => self.tool.clone(),
        }
    }

    /// What `POST /api/runs/:id/steps` is sent for it.
    pub fn sent(&self) -> Sent {
        Sent {
            tool: self.tool.clone(),
            target: self.target.clone(),
            at: crate::status::rfc3339(self.at),
        }
    }
}

/// A step as Copland takes it (`parseStep` in `src/domain/runs.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Sent {
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub at: String,
}

/// What one line of the runtime's output means.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// It used a tool.
    Step(Step),
    /// The model said something, as text.
    Text(String),
    /// The runtime said something about itself: its session, an error, a usage limit.
    Note(String),
    /// Its final result (Claude Code's `result` event).
    Result(usage::Result),
    /// An event with nothing for the log (a tool's output, the model's thinking, bookkeeping).
    Quiet,
    /// Not an event: the line goes to the log as it is.
    Plain,
}

/// Reads a run's output a line at a time, keeping what it has cost so far.
#[derive(Debug, Default)]
pub struct Reader {
    /// Where the run works, so a path in it is named from there.
    cwd: PathBuf,
    /// Claude Code: the assistant messages counted already (each comes once per content block).
    seen: HashSet<String>,
    tokens: [u64; 4],
    turns: u64,
    /// The usage changed since `live` was last taken.
    changed: bool,
    /// Codex: its last message, for its result, and whether it said any usage.
    last_text: Option<String>,
    codex: bool,
}

impl Reader {
    pub fn new(cwd: &Path) -> Self {
        Self {
            cwd: cwd.to_path_buf(),
            ..Self::default()
        }
    }

    /// What `line` means. A step's time is `now`.
    pub fn read(&mut self, line: &str, now: SystemTime) -> Vec<Event> {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            return vec![Event::Plain];
        }
        if let Some(r) = usage::read_line(trimmed) {
            return vec![Event::Result(r)];
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return vec![Event::Plain];
        };
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "assistant" => self.claude_message(&v, now),
            "user" | "stream_event" | "rate_limit_event" => vec![Event::Quiet],
            "system" => match v.get("subtype").and_then(Value::as_str) {
                Some("init") => vec![Event::Note(format!(
                    "# session: {}",
                    v.get("model").and_then(Value::as_str).unwrap_or("its model")
                ))],
                _ => vec![Event::Quiet],
            },
            "item.started" | "item.updated" | "item.completed" => {
                self.codex = true;
                self.codex_item(kind, v.get("item").unwrap_or(&Value::Null), now)
            }
            "turn.completed" => {
                self.codex = true;
                let u = v.get("usage").unwrap_or(&Value::Null);
                let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                let cached = n("cached_input_tokens");
                self.tokens[0] += n("input_tokens").saturating_sub(cached);
                self.tokens[1] += n("output_tokens");
                self.tokens[2] += cached;
                self.turns += 1;
                self.changed = true;
                vec![Event::Quiet]
            }
            "turn.failed" => vec![Event::Note(message(v.get("error").unwrap_or(&Value::Null)))],
            "error" => vec![Event::Note(message(&v))],
            "thread.started" | "turn.started" => {
                self.codex = true;
                vec![Event::Quiet]
            }
            _ => vec![Event::Plain],
        }
    }

    /// What it has cost so far, when that changed since this was last asked; a running total.
    pub fn live(&mut self) -> Option<Usage> {
        if !self.changed {
            return None;
        }
        self.changed = false;
        Some(self.usage())
    }

    fn usage(&self) -> Usage {
        Usage {
            input_tokens: self.tokens[0],
            output_tokens: self.tokens[1],
            cache_read_tokens: self.tokens[2],
            cache_write_tokens: self.tokens[3],
            cost_usd: None,
            turns: Some(self.turns),
            duration_ms: None,
            from_handoff: false,
        }
    }

    /// Codex says no result of its own: its last message and the usage its turns said, once the
    /// stream has ended. None for anything but Codex's `--json`.
    pub fn codex_result(&self) -> Option<usage::Result> {
        self.codex.then(|| usage::Result {
            text: self.last_text.clone().unwrap_or_default(),
            usage: self.usage(),
        })
    }

    fn claude_message(&mut self, v: &Value, now: SystemTime) -> Vec<Event> {
        let Some(m) = v.get("message") else {
            return vec![Event::Quiet];
        };
        /* One event per content block, each with the message's usage: count each message once. */
        let id = m.get("id").and_then(Value::as_str).map(str::to_string);
        if let (Some(id), Some(u)) = (id, m.get("usage")) {
            if self.seen.insert(id) {
                let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                self.tokens[0] += n("input_tokens");
                self.tokens[1] += n("output_tokens");
                self.tokens[2] += n("cache_read_input_tokens");
                self.tokens[3] += n("cache_creation_input_tokens");
                self.turns += 1;
                self.changed = true;
            }
        }
        let blocks = m.get("content").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut out = Vec::new();
        for b in &blocks {
            match b.get("type").and_then(Value::as_str) {
                Some("tool_use") => {
                    let name = b.get("name").and_then(Value::as_str).unwrap_or("tool");
                    let input = b.get("input").unwrap_or(&Value::Null);
                    out.push(Event::Step(self.claude_step(name, input, now)));
                }
                Some("text") => {
                    if let Some(t) = b.get("text").and_then(Value::as_str).filter(|t| !t.trim().is_empty()) {
                        out.push(Event::Text(t.trim_end().to_string()));
                    }
                }
                _ => {}
            }
        }
        if out.is_empty() {
            out.push(Event::Quiet);
        }
        out
    }

    fn claude_step(&self, name: &str, input: &Value, now: SystemTime) -> Step {
        let s = |k: &str| input.get(k).and_then(Value::as_str);
        let (tool, target) = match name {
            "Bash" => ("bash".to_string(), s("command").and_then(command_words)),
            "Edit" | "MultiEdit" | "NotebookEdit" => ("edit".to_string(), s("file_path").or(s("notebook_path")).map(|p| self.path(p))),
            "Write" => ("write".to_string(), s("file_path").map(|p| self.path(p))),
            "Read" => ("read".to_string(), s("file_path").map(|p| self.path(p))),
            "Glob" => ("glob".to_string(), s("pattern").map(str::to_string)),
            "Grep" => ("grep".to_string(), s("pattern").map(str::to_string)),
            "WebFetch" => ("fetch".to_string(), s("url").map(host_of)),
            "WebSearch" => ("search".to_string(), s("query").map(str::to_string)),
            "Task" | "Agent" => ("agent".to_string(), s("description").map(str::to_string)),
            "TodoWrite" => ("todo".to_string(), None),
            _ => match name.strip_prefix("mcp__").and_then(|r| r.split_once("__")) {
                /* mcp__copland__claim_task: the server's tool, and the task when it names one. */
                Some((server, t)) => (format!("{server}.{t}"), s("task").map(str::to_string)),
                None => (name.to_lowercase(), None),
            },
        };
        step(&tool, target, now)
    }

    fn codex_item(&mut self, kind: &str, item: &Value, now: SystemTime) -> Vec<Event> {
        let s = |k: &str| item.get(k).and_then(Value::as_str);
        let started = kind == "item.started";
        let completed = kind == "item.completed";
        match s("type") {
            Some("command_execution") if started => {
                vec![Event::Step(step("bash", s("command").map(unwrap_shell).and_then(|c| command_words(&c)), now))]
            }
            Some("mcp_tool_call") if started => {
                let tool = format!("{}.{}", s("server").unwrap_or("mcp"), s("tool").unwrap_or("tool"));
                vec![Event::Step(step(&tool, None, now))]
            }
            Some("web_search") if started => vec![Event::Step(step("search", s("query").map(str::to_string), now))],
            Some("file_change") if completed => {
                let changes = item.get("changes").and_then(Value::as_array).cloned().unwrap_or_default();
                let steps: Vec<Event> = changes
                    .iter()
                    .filter_map(|c| c.get("path").and_then(Value::as_str))
                    .map(|p| Event::Step(step("edit", Some(self.path(p)), now)))
                    .collect();
                if steps.is_empty() { vec![Event::Quiet] } else { steps }
            }
            Some("agent_message") if completed => match s("text").filter(|t| !t.trim().is_empty()) {
                Some(t) => {
                    self.last_text = Some(t.to_string());
                    vec![Event::Text(t.trim_end().to_string())]
                }
                None => vec![Event::Quiet],
            },
            Some("error") if completed => vec![Event::Note(s("message").unwrap_or("error").to_string())],
            _ => vec![Event::Quiet],
        }
    }

    /// A path as the step names it: from the run's directory when it is in it.
    fn path(&self, p: &str) -> String {
        let path = Path::new(p);
        match path.strip_prefix(&self.cwd) {
            Ok(rel) if !self.cwd.as_os_str().is_empty() && !rel.as_os_str().is_empty() => rel.display().to_string(),
            _ => p.to_string(),
        }
    }
}

/// A step, its tool name held to what Copland takes and its target to one short line.
fn step(tool: &str, target: Option<String>, at: SystemTime) -> Step {
    let mut tool: String = tool
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || "_.:-".contains(c) { c } else { '_' })
        .take(TOOL_MAX)
        .collect();
    if tool.is_empty() {
        tool = "tool".to_string();
    }
    Step {
        tool,
        target: target.and_then(|t| short(&t)),
        at,
    }
}

/// One line, trimmed, cut to `TARGET_MAX` with an ellipsis; None when nothing is left.
pub fn short(text: &str) -> Option<String> {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    if line.chars().count() <= TARGET_MAX {
        return Some(line);
    }
    Some(line.chars().take(TARGET_MAX - 1).chain(['…']).collect())
}

/// A command's first words, the program and what it is asked ("npm run check", "gh pr checks
/// 134"): at most `COMMAND_WORDS`, from its first line, and none from where it quotes, expands,
/// assigns or pipes, so a value on the command line (a token in a header, a commit message)
/// never goes into a step.
pub fn command_words(command: &str) -> Option<String> {
    let first = command.lines().find(|l| !l.trim().is_empty())?;
    let mut words = Vec::new();
    for w in first.split_whitespace() {
        let stops = w.contains(['"', '\'', '$', '`', '=', '|', ';', '&', '>', '<', '(', ')', '{', '}']) || w.len() > 40;
        if stops || words.len() == COMMAND_WORDS {
            break;
        }
        words.push(w);
    }
    short(&words.join(" "))
}

/// Codex runs a command through a shell: `bash -lc 'npm test'` is `npm test`.
fn unwrap_shell(command: &str) -> String {
    let c = command.trim();
    for shell in ["/bin/bash -lc ", "bash -lc ", "/bin/sh -c ", "sh -c ", "/bin/zsh -lc ", "zsh -lc "] {
        if let Some(rest) = c.strip_prefix(shell) {
            return rest.trim().trim_matches(['\'', '"']).to_string();
        }
    }
    c.to_string()
}

/// A fetched URL's host: where it went, without its path or query.
fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    rest.split(['/', '?', '#']).next().unwrap_or(rest).to_string()
}

/// The message of an error event.
fn message(v: &Value) -> String {
    v.get("message").and_then(Value::as_str).unwrap_or("error").to_string()
}

/// "[12:03:04] edit src/x.ts": a step as the run log has it, the time in UTC.
pub fn log_line(s: &Step) -> String {
    let at = crate::status::rfc3339(s.at);
    format!("[{}] {}", at.get(11..19).unwrap_or(&at), s.line())
}

/// Whether a run log's line is a step (`log_line`), for `tail`.
pub fn is_step_line(line: &str) -> bool {
    let b = line.as_bytes();
    b.len() > 10 && b[0] == b'[' && b[9] == b']' && b[3] == b':' && b[6] == b':'
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at() -> SystemTime {
        SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_765_713_784)
    }

    fn steps(events: &[Event]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                Event::Step(s) => Some(s.line()),
                _ => None,
            })
            .collect()
    }

    /// What Claude Code 2.1 prints with `--output-format stream-json --verbose`, trimmed: the
    /// session, a message with text and a tool call (one event per block, the same usage), the
    /// tool's result, and the result.
    #[test]
    fn claude_streams_steps_text_usage_and_its_result() {
        let mut r = Reader::new(Path::new("/code/copland/COPL-1"));
        let init = r#"{"type":"system","subtype":"init","session_id":"s","model":"claude-opus-5-5","tools":["Bash"]}"#;
        assert_eq!(r.read(init, at()), vec![Event::Note("# session: claude-opus-5-5".into())]);
        let usage = r#""usage":{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":300,"cache_creation_input_tokens":40}"#;
        let text = format!(r#"{{"type":"assistant","message":{{"id":"m1","content":[{{"type":"text","text":"Reading the routes."}}],{usage}}}}}"#);
        let edit = format!(
            r#"{{"type":"assistant","message":{{"id":"m1","content":[{{"type":"tool_use","id":"t","name":"Edit","input":{{"file_path":"/code/copland/COPL-1/src/x.ts","old_string":"secret","new_string":"x"}}}}],{usage}}}}}"#
        );
        assert_eq!(r.read(&text, at()), vec![Event::Text("Reading the routes.".into())]);
        let e = r.read(&edit, at());
        assert_eq!(steps(&e), ["edit src/x.ts"]);
        let live = r.live().expect("usage changed");
        assert_eq!((live.input_tokens, live.output_tokens, live.cache_read_tokens, live.cache_write_tokens), (10, 20, 300, 40));
        assert_eq!(live.turns, Some(1), "one message, counted once");
        assert_eq!(r.live(), None, "nothing new since");
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"the file's contents"}]}}"#;
        assert_eq!(r.read(result, at()), vec![Event::Quiet], "a tool's output never goes anywhere");
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Done.","num_turns":3,"total_cost_usd":0.5,"usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation_input_tokens":4}}"#;
        match r.read(done, at()).as_slice() {
            [Event::Result(res)] => assert_eq!((res.text.as_str(), res.usage.cost_usd), ("Done.", Some(0.5))),
            other => panic!("{other:?}"),
        }
        assert_eq!(r.codex_result(), None);
    }

    #[test]
    fn each_claude_tool_names_what_it_worked_on() {
        let r = Reader::new(Path::new("/w"));
        let s = |name: &str, input: &str| r.claude_step(name, &serde_json::from_str(input).unwrap(), at()).line();
        assert_eq!(s("Bash", r#"{"command":"npm run check"}"#), "bash npm run check");
        assert_eq!(s("Read", r#"{"file_path":"/elsewhere/a.md"}"#), "read /elsewhere/a.md");
        assert_eq!(s("Grep", r#"{"pattern":"heartbeat"}"#), "grep heartbeat");
        assert_eq!(s("WebFetch", r#"{"url":"https://example.com/a?b=c"}"#), "fetch example.com");
        assert_eq!(s("mcp__copland__claim_task", r#"{"task":"COPL-1"}"#), "copland.claim_task COPL-1");
        assert_eq!(s("mcp__copland__comment_on_task", r#"{"task":"COPL-1","text":"a long comment"}"#), "copland.comment_on_task COPL-1");
        assert_eq!(s("TodoWrite", r#"{"todos":[{"content":"private plan"}]}"#), "todo");
        assert_eq!(s("Some Tool!", "{}"), "some_tool_");
    }

    #[test]
    fn a_command_is_its_first_words_never_a_value() {
        assert_eq!(command_words("npm run check").as_deref(), Some("npm run check"));
        assert_eq!(command_words("gh pr checks 134 --watch --interval 30").as_deref(), Some("gh pr checks 134"));
        assert_eq!(command_words("curl -H \"Authorization: Bearer cplr_x\" https://x").as_deref(), Some("curl -H"));
        assert_eq!(command_words("git commit -m 'COPL-1: x'").as_deref(), Some("git commit -m"));
        assert_eq!(command_words("TOKEN=abc npm publish").as_deref(), None);
        assert_eq!(command_words("cat secrets.txt | grep key").as_deref(), Some("cat secrets.txt"));
        assert_eq!(command_words("\n\ncargo test\nsecond line").as_deref(), Some("cargo test"));
    }

    #[test]
    fn a_target_is_one_short_line() {
        assert_eq!(short("a\n  b ").as_deref(), Some("a b"));
        let long = short(&"x".repeat(200)).unwrap();
        assert_eq!(long.chars().count(), TARGET_MAX);
        assert!(long.ends_with('…'));
        assert_eq!(short("  "), None);
    }

    /// What `codex exec --json` prints, trimmed.
    #[test]
    fn codex_streams_steps_and_says_its_usage() {
        let mut r = Reader::new(Path::new("/w"));
        assert_eq!(r.read(r#"{"type":"thread.started","thread_id":"t"}"#, at()), vec![Event::Quiet]);
        let cmd = r#"{"type":"item.started","item":{"id":"i1","type":"command_execution","command":"bash -lc 'npm test'","status":"in_progress"}}"#;
        assert_eq!(steps(&r.read(cmd, at())), ["bash npm test"]);
        let done = r#"{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"bash -lc 'npm test'","aggregated_output":"secret output","exit_code":0}}"#;
        assert_eq!(r.read(done, at()), vec![Event::Quiet]);
        let change = r#"{"type":"item.completed","item":{"id":"i2","type":"file_change","changes":[{"path":"/w/src/a.rs","kind":"update"}]}}"#;
        assert_eq!(steps(&r.read(change, at())), ["edit src/a.rs"]);
        let mcp = r#"{"type":"item.started","item":{"id":"i3","type":"mcp_tool_call","server":"copland","tool":"claim_task"}}"#;
        assert_eq!(steps(&r.read(mcp, at())), ["copland.claim_task"]);
        let said = r#"{"type":"item.completed","item":{"id":"i4","type":"agent_message","text":"Done, pushed."}}"#;
        assert_eq!(r.read(said, at()), vec![Event::Text("Done, pushed.".into())]);
        let turn = r#"{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50}}"#;
        r.read(turn, at());
        let res = r.codex_result().expect("codex");
        assert_eq!(res.text, "Done, pushed.");
        assert_eq!((res.usage.input_tokens, res.usage.cache_read_tokens, res.usage.output_tokens, res.usage.turns), (200, 800, 50, Some(1)));
        let limit = r#"{"type":"error","message":"You've hit your usage limit. Try again in 4 days 20 hours 9 minutes."}"#;
        assert!(matches!(r.read(limit, at()).as_slice(), [Event::Note(n)] if n.starts_with("You've hit your usage limit")));
    }

    #[test]
    fn anything_else_goes_to_the_log_as_it_is() {
        let mut r = Reader::new(Path::new("/w"));
        assert_eq!(r.read("plain text", at()), vec![Event::Plain]);
        assert_eq!(r.read(r#"{"not":"an event"}"#, at()), vec![Event::Plain]);
        assert_eq!(r.read("{broken", at()), vec![Event::Plain]);
    }

    #[test]
    fn a_step_line_in_the_log() {
        let s = step("edit", Some("src/x.ts".into()), at());
        let line = log_line(&s);
        assert!(line.ends_with("] edit src/x.ts"), "{line}");
        assert!(is_step_line(&line));
        assert!(!is_step_line("# copland-daemon: run x"));
        assert_eq!(s.sent().at, crate::status::rfc3339(at()));
    }
}
