//! This machine's switch for an agent (COPL-282): the one on/off there is, the same switch as the
//! one under /wired (`PUT /api/agents/:id/hosts/:hostname`, COPL-263). The tray and the box flip
//! it here as the agent's owner, with the write token the box keeps (`owner_write_token_file`);
//! the daemon hears it on the agent's socket and starts or stops work. Stopping the daemon is no
//! longer how an agent is turned off.

use std::path::Path;

use anyhow::{Context as _, Result, bail};

use crate::Config;
use crate::api::Api;

/// What the menu says when there is no write token to flip the switch with.
pub const NO_WRITE_TOKEN: &str = "the switch needs your write token: send one of your agents a message from the box once \
                                  (it asks for it then), or switch this machine under /wired";

/// The label for an agent's switch on this machine: what flipping it does.
pub fn label(name: &str, off_in_copland: bool) -> String {
    match off_in_copland {
        true => format!("Turn {name} on here"),
        false => format!("Turn {name} off here"),
    }
}

/// Turn the agent `agent` (its user id or name) on or off on this machine, as the owner of the
/// agents in `config`. Refused before any request when there is no write token or no hostname.
pub async fn set(config: &Path, agent: &str, on: bool) -> Result<()> {
    let loaded = Config::load(config).context("reading the config")?;
    let Some(owner) = loaded.owner else {
        bail!("{NO_WRITE_TOKEN}");
    };
    let Some(write) = owner.write else {
        bail!("{NO_WRITE_TOKEN}");
    };
    let Some(host) = crate::setup::host() else {
        bail!("this machine has no hostname Copland can name it by");
    };
    Api::new(&owner.url)?
        .switch_host(&write, agent, &host, on)
        .await
        .with_context(|| format!("turning it {} on {host}", if on { "on" } else { "off" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_label_says_what_flipping_does() {
        assert_eq!(label("dev", true), "Turn dev on here");
        assert_eq!(label("dev", false), "Turn dev off here");
    }

    #[tokio::test]
    async fn without_a_write_token_nothing_is_sent() {
        let dir = std::env::temp_dir().join(format!("copland-switch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = dir.join("daemon.toml");
        std::fs::write(
            &config,
            format!(
                "owner_token = \"cpl_me\"\n[[agent]]\nurl = \"http://127.0.0.1:9\"\nhandle = \"me/dev\"\ntoken = \"cpl_a\"\n\
                 command = [\"x\"]\nworkdir = \"{}\"\n",
                dir.display()
            ),
        )
        .unwrap();
        let err = set(&config, "dev", true).await.unwrap_err();
        assert!(err.to_string().contains("write token"), "{err}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
