{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.web-library;
  settingsFormat = pkgs.formats.json { };
  login = cfg.session == "login";
  hostConfig =
    if login then
      {
        inherit (cfg)
          apiOrigin
          streaming
          includeUserGroups
          settings
          ;
      }
    else
      {
        inherit (cfg)
          apiOrigin
          signInUrl
          includeUserGroups
          settings
          ;
      };
  indexFile = pkgs.writeText "index.html" (
    builtins.replaceStrings
      [ "@hostConfig@" ]
      [ (lib.replaceStrings [ "<" ] [ "\\u003c" ] (builtins.toJSON hostConfig)) ]
      (builtins.readFile (if login then ./session.html else ./index.html))
  );
  apiAuthority =
    if cfg.apiOrigin == null then cfg.hostName else lib.removePrefix "https://" cfg.apiOrigin;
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
    [ "'self'" ]
    ++ lib.optional (cfg.apiOrigin != null) cfg.apiOrigin
    ++ lib.optional cfg.streaming "wss://${apiAuthority}"
    ++ lib.optional (cfg.storageOrigin != null) cfg.storageOrigin
    ++ settingOrigins
  );
  imageSources = [
    "'self'"
    "data:"
    "blob:"
  ]
  ++ lib.optional (cfg.storageOrigin != null) cfg.storageOrigin;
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
      type = lib.types.nullOr (
        lib.types.strMatching "https://[^/?#@[:space:]]+"
        // {
          description = "HTTPS origin without credentials, path, query or fragment";
        }
      );
      default = null;
      example = "https://api.example.org";
      description = ''
        Public origin of xotero, the origin of `services.xotero.publicUrl`.
        Null serves the API from the Web Library origin through the same
        reverse proxy. A separate origin needs
        `services.xotero.webLibraryOrigin` set to this host's origin.
      '';
    };

    signInUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "https://api.example.org/oauth2/start?rd=https%3A%2F%2Flibrary.example.org%2F";
      description = ''
        Sign-in page of the identity proxy. The page sends the browser there
        when the proxy answers the session request with 401, then finishes the
        sign-in once the proxy sends the browser back. Null shows the error
        and the Sign in button again.
      '';
    };

    session = lib.mkOption {
      type = lib.types.enum [
        "cookie"
        "login"
      ];
      default = "cookie";
      description = ''
        How the page signs in. `cookie` uses the session cookie of
        `/xotero/web/session` behind the identity proxy of `signInUrl`.
        `login` sends the browser to xotero's login page, keeps the login
        session in the page and calls the data API with its access token.
        It needs `apiOrigin`, `storageOrigin`, and this host's origin in
        `services.xotero.uiOrigins`. Its Content-Security-Policy loads
        scripts only from this host, so `settings.citeprocURL` must stay on
        it.
      '';
    };

    storageOrigin = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.strMatching "https?://[^/?#@[:space:]]+"
        // {
          description = "HTTP or HTTPS origin without credentials, path, query or fragment";
        }
      );
      default = null;
      example = "https://storage.example.org";
      description = ''
        Origin of the object storage that xotero's pre-signed URLs point to.
        With the login session the page may connect only to the origins it
        needs, and it uploads files and reads PDFs there.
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
    assertions = [
      {
        assertion = login -> cfg.apiOrigin != null && cfg.storageOrigin != null;
        message = "services.web-library.session = \"login\" requires services.web-library.apiOrigin and services.web-library.storageOrigin.";
      }
    ];

    services.nginx = {
      enable = true;
      virtualHosts.${cfg.hostName} = {
        root = pkgs.linkFarm "web-library-site" (
          {
            "index.html" = indexFile;
            static = "${cfg.package}/share/web-library/static";
          }
          // lib.optionalAttrs login { "session.js" = ./session.js; }
        );
        locations = {
          "/" = {
            tryFiles = "/index.html =404";
            extraConfig = lib.mkIf login ''
              add_header Content-Security-Policy "${contentSecurityPolicy "'none'"}" always;
            '';
          };
          "/static/" = {
            tryFiles = "$uri =404";
            extraConfig = lib.mkIf login ''
              add_header Content-Security-Policy "${contentSecurityPolicy "'self'"}" always;
            '';
          };
        }
        // lib.optionalAttrs login { "= /session.js".tryFiles = "$uri =404"; };
      };
    };
  };
}
