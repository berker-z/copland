//! `copland-daemon tail <task or run>` (COPL-279): follow a run's log on this machine as it is
//! written, a line a step. The run is named by its task's key (its newest run here) or by its id,
//! the short one ("8f31") or more of it. The log is already readable for a run whose runtime
//! streams its events (`runner::copy_stdout`); a line of JSON in an older one is read the same way
//! (`stream::Reader`), so nothing comes out as raw JSON. It follows until the run's last line,
//! the daemon's word on how it ended, or until interrupted.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Result, bail};

use crate::stream::{self, Event};

/// How often a followed log is looked at for more.
const EVERY: Duration = Duration::from_millis(500);

/// The daemon's first line in every run log: `# copland-daemon: run <id>, @<handle> on <key>, in <dir>`.
const HEADER: &str = "# copland-daemon: run ";
const DAEMON: &str = "# copland-daemon: ";

/// Whether `which` names a task ("COPL-12") rather than a run.
fn is_task_key(which: &str) -> bool {
    match which.split_once('-') {
        Some((board, n)) => {
            board.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && board.chars().all(|c| c.is_ascii_alphanumeric())
                && !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// The run log `which` names in `state_dir/runs`: a task's newest, or the one run whose id starts
/// with it (dashes or not). An error says what it found instead.
pub fn find(state_dir: &Path, which: &str) -> Result<PathBuf> {
    let dir = state_dir.join("runs");
    let which = which.trim().trim_start_matches('@');
    let logs: Vec<(PathBuf, SystemTime)> = fs::read_dir(&dir)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "log"))
                .map(|p| {
                    let at = fs::metadata(&p).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
                    (p, at)
                })
                .collect()
        })
        .unwrap_or_default();
    if logs.is_empty() {
        bail!("no run logs in {}: no run has started on this machine", dir.display());
    }
    let mut found: Vec<&(PathBuf, SystemTime)> = if is_task_key(which) {
        let on = format!(" ON {},", which.to_uppercase());
        logs.iter().filter(|(p, _)| header(p).is_some_and(|h| h.to_uppercase().contains(&on))).collect()
    } else {
        let want = which.replace('-', "").to_lowercase();
        if want.is_empty() {
            bail!("name a task (COPL-12) or a run (8f31)");
        }
        logs.iter()
            .filter(|(p, _)| {
                p.file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.replace('-', "").to_lowercase().starts_with(&want))
            })
            .collect()
    };
    found.sort_by_key(|(_, at)| *at);
    match (found.last(), is_task_key(which), found.len()) {
        (None, true, _) => bail!("no run of {which} on this machine"),
        (None, false, _) => bail!("no run {which} on this machine"),
        (Some(_), false, n) if n > 1 => bail!("{n} runs start with {which}: give more of its id"),
        (Some((p, _)), _, _) => Ok(p.clone()),
    }
}

/// A log's first line, when it is the daemon's header.
fn header(path: &Path) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let mut head = [0u8; 512];
    let n = f.read(&mut head).ok()?;
    let text = String::from_utf8_lossy(&head[..n]);
    let first = text.lines().next()?;
    first.starts_with(HEADER).then(|| first.to_string())
}

/// What a log's line shows as: a stream event as a person reads it, nothing for one with nothing
/// to show, anything else as it is.
fn shown(reader: &mut stream::Reader, line: &str) -> Vec<String> {
    reader
        .read(line, SystemTime::now())
        .into_iter()
        .filter_map(|e| match e {
            Event::Step(s) => Some(stream::log_line(&s)),
            Event::Text(t) | Event::Note(t) => Some(t),
            Event::Result(r) => Some(format!("{}\n# usage: {}", r.text.trim_end(), r.usage.line())),
            Event::Quiet => None,
            Event::Plain => Some(line.to_string()),
        })
        .collect()
}

/// Whether a line is the daemon's last one in a run's log: how the run ended.
fn is_last(line: &str) -> bool {
    line.strip_prefix(DAEMON)
        .is_some_and(|rest| !rest.starts_with("run ") && !rest.starts_with("the runtime's result"))
}

/// Print the log at `path` to `out`, then what is added to it, until its last line. With
/// `follow` false, only what is there now.
pub async fn follow(path: &Path, follow: bool, out: &mut impl Write) -> Result<()> {
    let mut file = File::open(path)?;
    let mut reader = stream::Reader::new(Path::new(""));
    let mut pending = String::new();
    let mut at = 0u64;
    loop {
        let len = file.metadata()?.len();
        if len < at {
            /* Rewritten from the start: read it again. */
            at = 0;
            pending.clear();
        }
        if len > at {
            file.seek(SeekFrom::Start(at))?;
            let mut bytes = Vec::new();
            Read::by_ref(&mut file).take(len - at).read_to_end(&mut bytes)?;
            at = len;
            pending.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(i) = pending.find('\n') {
                let line: String = pending.drain(..=i).collect();
                let line = line.trim_end_matches(['\n', '\r']);
                for s in shown(&mut reader, line) {
                    writeln!(out, "{s}")?;
                }
                if is_last(line) {
                    out.flush()?;
                    return Ok(());
                }
            }
            out.flush()?;
        }
        if !follow {
            if !pending.is_empty() {
                writeln!(out, "{pending}")?;
            }
            return Ok(());
        }
        tokio::time::sleep(EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("copland-tail-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("runs")).unwrap();
        d
    }

    fn log(d: &Path, id: &str, key: &str, body: &str) -> PathBuf {
        let p = d.join("runs").join(format!("{id}.log"));
        fs::write(&p, format!("{HEADER}{id}, @me/dev on {key}, in /w\n# argv: []\n{body}")).unwrap();
        p
    }

    #[test]
    fn a_run_is_found_by_its_task_or_its_id() {
        let d = dir("find");
        let old = log(&d, "8f31aaaa-0000-0000-0000-000000000001", "COPL-12", "");
        std::thread::sleep(Duration::from_millis(20));
        let new = log(&d, "9c02bbbb-0000-0000-0000-000000000002", "COPL-12", "");
        log(&d, "8f32cccc-0000-0000-0000-000000000003", "COPL-120", "");
        assert_eq!(find(&d, "copl-12").unwrap(), new, "the task's newest run, and not COPL-120's");
        assert_eq!(find(&d, "8f31").unwrap(), old);
        assert!(find(&d, "8f3").unwrap_err().to_string().contains("2 runs start with 8f3"));
        assert!(find(&d, "COPL-9").unwrap_err().to_string().contains("no run of COPL-9"));
        assert!(find(&d, "ffff").unwrap_err().to_string().contains("no run ffff"));
        assert!(find(&dir("empty"), "COPL-1").unwrap_err().to_string().contains("no run logs"));
    }

    #[tokio::test]
    async fn the_log_reads_a_line_a_step_never_raw_json() {
        let d = dir("follow");
        let body = concat!(
            "[12:03:04] edit src/x.ts\n",
            r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","name":"Bash","input":{"command":"npm run check"}}]}}"#,
            "\n",
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"secret output"}]}}"#,
            "\n",
            "plain words\n",
            "# copland-daemon: exit 0 after 3.8s\n",
            "after the end\n",
        );
        let p = log(&d, "8f31", "COPL-1", body);
        let mut out = Vec::new();
        follow(&p, true, &mut out).await.unwrap();
        let out = String::from_utf8(out).unwrap();
        assert!(out.contains("[12:03:04] edit src/x.ts\n"), "{out}");
        assert!(out.contains("] bash npm run check\n"), "{out}");
        assert!(!out.contains('{'), "{out}");
        assert!(!out.contains("secret output"));
        assert!(out.contains("plain words"));
        assert!(out.trim_end().ends_with("# copland-daemon: exit 0 after 3.8s"), "stops at the last line: {out}");
    }

    #[test]
    fn a_task_key_is_told_from_a_run_id() {
        assert!(is_task_key("COPL-12") && is_task_key("copl-12") && is_task_key("CPL2-1"));
        assert!(!is_task_key("8f31") && !is_task_key("8f31aaaa-0000") && !is_task_key("COPL-") && !is_task_key("-12"));
    }
}
