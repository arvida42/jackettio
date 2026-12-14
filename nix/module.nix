{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.jackettio;

  toEnvValue = value: if lib.isBool value then lib.boolToString value else toString value;
in
{
  options.services.jackettio = {
    enable = lib.mkEnableOption "Jackettio, a Stremio addon that resolves streams using Jackett and Debrid";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.jackettio;
      defaultText = lib.literalExpression "pkgs.jackettio";
      description = "The Jackettio package to run.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 4000;
      description = "Port to listen on. Jackettio listens on every interface.";
    };

    jackettUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://localhost:9117";
      example = "https://jackett.example.com";
      description = "Base URL of the Jackett instance to query.";
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.oneOf [
          lib.types.str
          lib.types.int
          lib.types.bool
        ]
      );
      default = { };
      example = {
        ADDON_NAME = "My Jackettio";
        DEFAULT_QUALITIES = "720, 1080, 2160";
        DEFAULT_MAX_TORRENTS = 10;
        TRUST_CF_IP_HEADER = true;
      };
      description = ''
        Extra environment variables for Jackettio. See
        <https://github.com/arvida42/jackettio/blob/master/src/lib/config.js>
        for every setting it reads. Keep secrets such as `JACKETT_API_KEY` and
        `TMDB_ACCESS_TOKEN` out of here, since this ends up in the Nix store;
        use {option}`services.jackettio.environmentFile` instead.
      '';
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      example = "/run/secrets/jackettio";
      description = ''
        Environment file holding settings that must not reach the world-readable
        Nix store, read by systemd as `EnvironmentFile`. It should set
        `JACKETT_API_KEY`, and may set `TMDB_ACCESS_TOKEN`.
      '';
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open {option}`services.jackettio.port` in the firewall.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.jackettio = {
      description = "Jackettio, a Stremio addon for Jackett and Debrid";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];

      environment = lib.mapAttrs (_: toEnvValue) cfg.settings // {
        NODE_ENV = "production";
        PORT = toString cfg.port;
        JACKETT_URL = cfg.jackettUrl;
        DATA_FOLDER = "/var/lib/jackettio";
      };

      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        EnvironmentFile = lib.mkIf (cfg.environmentFile != null) [ cfg.environmentFile ];
        DynamicUser = true;
        StateDirectory = "jackettio";
        Restart = "on-failure";
        RestartSec = 5;

        CapabilityBoundingSet = "";
        DevicePolicy = "closed";
        LockPersonality = true;
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateTmp = true;
        PrivateUsers = true;
        ProcSubset = "pid";
        ProtectClock = true;
        ProtectControlGroups = true;
        ProtectHome = true;
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectProc = "invisible";
        ProtectSystem = "strict";
        RemoveIPC = true;
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [
          "@system-service"
          "~@privileged"
        ];
        UMask = "0077";
      };
    };

    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];
  };
}
