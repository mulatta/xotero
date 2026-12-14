{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.web-library;
  settingsFormat = pkgs.formats.json { };
  hostConfig = {
    inherit (cfg)
      apiOrigin
      streaming
      includeUserGroups
      settings
      ;
  };
  indexFile = pkgs.writeText "index.html" (
    builtins.replaceStrings
      [ "@hostConfig@" ]
      [ (lib.replaceStrings [ "<" ] [ "\\u003c" ] (builtins.toJSON hostConfig)) ]
      (builtins.readFile ./session.html)
  );
  zoteroStyles = {
    stylesSourceUrl = "https://www.zotero.org/styles-files/styles.json";
    stylesBaseUrl = "https://www.zotero.org/styles/";
  };
  settingOrigins =
    lib.concatMap
      (
        key:
        let
          origin = builtins.match "([a-z]+://[^/?#]+).*" ((zoteroStyles // cfg.settings).${key} or "");
        in
        lib.optional (origin != null) (lib.head origin)
      )
      (
        lib.attrNames zoteroStyles
        ++ [
          "translateUrl"
          "recognizerUrl"
          "localesURL"
        ]
      );
  connectSources = lib.unique (
    [
      "'self'"
      cfg.apiOrigin
    ]
    ++ lib.optional cfg.streaming "wss://${lib.removePrefix "https://" cfg.apiOrigin}"
    ++ [ cfg.storageOrigin ]
    ++ settingOrigins
  );
  imageSources = [
    "'self'"
    "data:"
    "blob:"
    cfg.storageOrigin
  ];
  contentSecurityPolicy =
    frameAncestors:
    lib.concatStringsSep "; " [
      "default-src 'none'"
      "script-src 'self' 'wasm-unsafe-eval'"
      "worker-src 'self' blob:"
      "style-src 'self' 'unsafe-inline'"
      "img-src ${lib.concatStringsSep " " imageSources}"
      "font-src 'self'"
      "frame-src 'self'"
      "connect-src ${lib.concatStringsSep " " connectSources}"
      "base-uri 'none'"
      "form-action 'none'"
      "frame-ancestors ${frameAncestors}"
    ];
in
{
  options.services.web-library = {
    enable = lib.mkEnableOption "Web Library static hosting with Nginx";
    package = lib.mkPackageOption pkgs "web-library" { };

    hostName = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "library.example.org";
      description = ''
        Nginx virtual host that serves Web Library. Configure its TLS through
        `services.nginx.virtualHosts.<hostName>`.
      '';
    };

    apiOrigin = lib.mkOption {
      type = lib.types.strMatching "https://[^/?#@[:space:]]+" // {
        description = "HTTPS origin without credentials, path, query or fragment";
      };
      example = "https://api.example.org";
      description = ''
        Public origin of xotero, the origin of `services.xotero.publicUrl`.
        The page sends the browser to xotero's login page there, keeps the
        login session in the page and calls the data API with its access
        token. List this host's origin in `services.xotero.uiOrigins`. The
        page's Content-Security-Policy loads scripts only from this host, so
        `settings.citeprocURL` must stay on it.
      '';
    };

    storageOrigin = lib.mkOption {
      type = lib.types.strMatching "https?://[^/?#@[:space:]]+" // {
        description = "HTTP or HTTPS origin without credentials, path, query or fragment";
      };
      example = "https://storage.example.org";
      description = ''
        Origin of the object storage that xotero's pre-signed URLs point to.
        The page may connect only to the origins it needs, and it uploads
        files and reads PDFs there.
      '';
    };

    streaming = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        Subscribe to xotero's change stream with the login session. Set it
        to `services.xotero.streaming.enable` of the API host.
      '';
    };

    includeUserGroups = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "List the signed-in user's groups beside My Library.";
    };

    settings = lib.mkOption {
      type = lib.types.submodule {
        freeformType = settingsFormat.type;
        options.userSlug = lib.mkOption {
          type =
            lib.types.addCheck (lib.types.strMatching "[A-Za-z0-9_-]+") (
              slug:
              !lib.elem slug [
                "groups"
                "static"
              ]
            )
            // {
              description = "a URL segment of letters, digits, underscores and hyphens excluding groups and static";
            };
          default = "library";
          description = ''
            Path segment of My Library in Web Library URLs. The group and
            asset routes reserve `groups` and `static`.
          '';
        };
      };
      default = { };
      example = {
        translateUrl = "https://translate.example.org";
        stylesSourceUrl = "https://library.example.org/csl/catalog.json";
      };
      description = ''
        Web Library configuration merged into the client configuration, such as
        `translateUrl`, `recognizerUrl`, `stylesSourceUrl`, `stylesBaseUrl`,
        `citeprocURL`, and `localesURL`. The API address, user, libraries and
        streaming address come from xotero and override these keys. The page is
        public, so keep credentials out of it.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    services.nginx = {
      enable = true;
      virtualHosts.${cfg.hostName} = {
        root = pkgs.linkFarm "web-library-site" {
          "index.html" = indexFile;
          "session.js" = ./session.js;
          static = "${cfg.package}/share/web-library/static";
        };
        locations = {
          "/" = {
            tryFiles = "/index.html =404";
            extraConfig = ''
              add_header Content-Security-Policy "${contentSecurityPolicy "'none'"}" always;
            '';
          };
          "/static/" = {
            tryFiles = "$uri =404";
            extraConfig = ''
              add_header Content-Security-Policy "${contentSecurityPolicy "'self'"}" always;
            '';
          };
          "= /session.js".tryFiles = "$uri =404";
        };
      };
    };
  };
}
