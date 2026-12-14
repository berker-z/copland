# The home-manager module the flake exports as `homeManagerModules.default`
# (and `.copland`): `services.copland`, the daemon as a systemd user service
# and the tray beside it (COPL-217). The option names are fixed: the CLI
# prints them when it finds itself in the Nix store (COPL-218).
#
# The daemon's unit is release/copland-daemon.service with this package's
# binary in ExecStart, the same keys and values; the flake's checks fail when
# the two drift (nix/checks.nix). Every rebuild points it at the current
# package, so an upgrade or a garbage collection never leaves it on an old
# store path, which is what `--install-service` gets wrong on Nix.
#
# The daemon always starts at login, and at boot with `loginctl enable-linger`;
# the tray starts with the graphical session (COPL-282). Which machine does an
# agent's work is its switch in Copland (COPL-262), which the tray and the box
# show, so stopping the daemon is no longer how agents are turned off, and the
# old `autostart` and `tray.autostart` options do nothing but warn. Quitting the
# tray closes only the tray.
{ mkCopland }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.copland;
  inherit (lib) types mkOption;

  config' = lib.optionals (cfg.configFile != null) [
    "--config"
    cfg.configFile
  ];
  exec = words: lib.concatStringsSep " " words;
  # The config the daemon reads: `configFile`, else its default,
  # `$XDG_CONFIG_HOME/copland/daemon.toml` (`%E` is systemd's for it).
  configPath = if cfg.configFile != null then cfg.configFile else "%E/copland/daemon.toml";

  # The runtimes first, then the profiles a NixOS or home-manager user's
  # programs are in, then a plain distribution's: the service manager's own
  # PATH is replaced by this one, so it has to name them. `%h` and `%u` are
  # systemd's, the home directory and the user name.
  path = lib.concatStringsSep ":" (
    map (p: "${lib.getBin p}/bin") cfg.runtimes
    ++ [
      "%h/.nix-profile/bin"
      "/etc/profiles/per-user/%u/bin"
      "/nix/var/nix/profiles/default/bin"
      "/run/wrappers/bin"
      "/run/current-system/sw/bin"
      "/usr/local/bin"
      "/usr/bin"
      "/bin"
    ]
  );
in
{
  options.services.copland = {
    enable = lib.mkEnableOption "the Copland daemon, which runs your Copland agents on this machine, as a systemd user service";

    autostart = mkOption {
      type = types.nullOr types.bool;
      default = null;
      visible = false;
      description = "Deprecated (COPL-282): the daemon always starts at login. Setting it only warns.";
    };

    package = mkOption {
      type = types.package;
      default = mkCopland pkgs;
      defaultText = lib.literalExpression "copland.lib.mkCopland pkgs";
      description = ''
        The package with `copland-daemon` and `copland-tray`. The default is
        built against this configuration's `pkgs`, so the box shares a glibc
        with the GPU driver it loads from `/run/opengl-driver`; its compiled
        dependencies still come from Cachix.
      '';
    };

    runtimes = mkOption {
      type = types.listOf types.package;
      default = [ ];
      example = lib.literalExpression "[ pkgs.claude-code pkgs.codex pkgs.git pkgs.gh ]";
      description = ''
        Packages whose `bin` goes on the service's PATH, ahead of the usual
        profiles (`~/.nix-profile`, `/etc/profiles/per-user/$USER`, the
        system's): the runtimes `daemon.toml` names (`claude`, `codex`,
        `droid`) and what their runs use (`git`, `gh`). Declared here, so they
        follow your configuration rather than whatever shell installed the
        service. At start the daemon also adds your login shell's PATH and
        `~/.local/bin` and the like (COPL-216), after these.
      '';
    };

    configFile = mkOption {
      type = types.nullOr (types.strMatching "(/|%h/)[^[:space:]$]+");
      default = null;
      example = "%h/.config/copland/work.toml";
      description = ''
        The daemon's config, as an absolute path (or `%h/…`, the home
        directory), given to the daemon and the tray with `--config`. `null`
        is the daemon's default, `$XDG_CONFIG_HOME/copland/daemon.toml`. It
        holds the agents' tokens, so it is written by `copland-daemon --setup`
        (or the box), not put in the Nix store.
      '';
    };

    tray.enable = mkOption {
      type = types.bool;
      default = true;
      example = false;
      description = ''
        `copland-tray`, the daemon's agents in your bar's tray and each one's
        switch for this machine, as a systemd user service started with the
        graphical session (`WantedBy=graphical-session.target`). A machine
        without one never starts it, so a server can leave it on.
      '';
    };

    tray.autostart = mkOption {
      type = types.nullOr types.bool;
      default = null;
      visible = false;
      description = "Deprecated (COPL-282): the tray always starts with the graphical session. Setting it only warns.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];

    warnings =
      lib.optional (cfg.autostart != null)
        "services.copland.autostart is deprecated and does nothing: the daemon always starts at login (COPL-282). Turn an agent off on this machine with its switch (the tray, the box, or /wired in Copland)."
      ++ lib.optional (cfg.tray.autostart != null)
        "services.copland.tray.autostart is deprecated and does nothing: the tray always starts with the graphical session (COPL-282).";

    systemd.user.services.copland-daemon = {
      Unit = {
        Description = "Copland daemon: runs your Copland agents on this machine";
        Documentation = "https://github.com/berker-z/copland/blob/main/daemon/README.md";
        # Until `copland-daemon --setup` writes the config, the unit is
        # skipped rather than started, so it doesn't fail and restart every
        # ten seconds (COPL-276). Setup ends saying to restart it, which
        # starts it then. Not a path unit: that would start it again after
        # `copland-daemon stop` while the config is there.
        ConditionPathExists = configPath;
      };
      Service = {
        ExecStart = exec (
          [
            "${cfg.package}/bin/copland-daemon"
            "--headless"
          ]
          ++ config'
        );
        ExecReload = exec (
          [
            "${cfg.package}/bin/copland-daemon"
            "reload"
          ]
          ++ config'
        );
        Environment = [ "PATH=${path}" ];
        Restart = "on-failure";
        RestartSec = 10;
        # SIGTERM to the daemon alone: it stops its runtimes and finishes
        # their runs as interrupted, so their tasks go back to todo.
        KillMode = "mixed";
      };
      Install.WantedBy = [ "default.target" ];
    };

    systemd.user.services.copland-tray = lib.mkIf cfg.tray.enable {
      Unit = {
        Description = "Copland tray: the daemon's agents in your bar";
        Documentation = "https://github.com/berker-z/copland/blob/main/daemon/README.md";
        PartOf = [ "graphical-session.target" ];
        After = [
          "graphical-session.target"
          "copland-daemon.service"
        ];
      };
      Service = {
        ExecStart = exec ([ "${cfg.package}/bin/copland-tray" ] ++ config');
        Restart = "on-failure";
        RestartSec = 10;
      };
      Install.WantedBy = [ "graphical-session.target" ];
    };
  };
}
