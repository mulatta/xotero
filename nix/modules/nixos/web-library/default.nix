{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.web-library;
  settingsFormat = pkgs.formats.json { };
  hostConfig = builtins.toJSON {
    inherit (cfg)
      apiOrigin
      signInUrl
      includeUserGroups
      settings
      ;
  };
  indexFile = pkgs.writeText "index.html" (
    builtins.replaceStrings [ "@hostConfig@" ] [ (lib.replaceStrings [ "<" ] [ "\\u003c" ] hostConfig) ]
      (builtins.readFile ./index.html)
  );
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
          static = "${cfg.package}/share/web-library/static";
        };
        locations."/".tryFiles = "/index.html =404";
        locations."/static/".tryFiles = "$uri =404";
      };
    };
  };
}
