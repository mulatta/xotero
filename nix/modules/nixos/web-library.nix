{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.web-library;
in
{
  options.services.web-library = {
    enable = lib.mkEnableOption "Web Library static hosting with Nginx";
    package = lib.mkPackageOption pkgs "web-library" { };

    hostName = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "library.example.org";
      description = "Nginx virtual host that serves Web Library.";
    };

    indexFile = lib.mkOption {
      type = lib.types.pathInStore;
      example = lib.literalExpression ''pkgs.writeText "index.html" (builtins.readFile ./index.html)'';
      description = ''
        Public HTML entry page. The page configures the browser client, including
        its API URL and any sign-in flow. The API can run on a separate host.
        The page can load bundled assets under /static/web-library/. Keep server
        credentials out of this file.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    services.nginx = {
      enable = true;
      virtualHosts.${cfg.hostName} = {
        root = pkgs.linkFarm "web-library-site" {
          "index.html" = cfg.indexFile;
          static = "${cfg.package}/share/web-library/static";
        };
        locations."/".tryFiles = "/index.html =404";
        locations."/static/".tryFiles = "$uri =404";
      };
    };
  };
}
