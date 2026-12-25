# NixOS module: non-root access to the PlayStation Access Controller and, if a profile is set,
# apply it whenever the controller is plugged in. See docs/headless-linux.md.
#
#   imports = [ ./ps-access.nix ];
#   services.ps-access = {
#     enable = true;
#     package = pkgs.callPackage ./package.nix { };   # see package.nix next to this file
#     profile = ./my-profile.json;                    # from the web Library, or `ps-access export`
#     slot = 1;
#   };
{ config, lib, pkgs, ... }:
let
  cfg = config.services.ps-access;
  match = ''SUBSYSTEM=="hidraw", KERNEL=="hidraw*", ATTRS{idVendor}=="054c", ATTRS{idProduct}=="0e5f"'';
  same = pkgs.writeShellScript "ps-access-same" ''
    ${lib.getExe cfg.package} diff ${toString cfg.slot} ${cfg.profile} --device "/dev/$1" | ${pkgs.gnugrep}/bin/grep -qF "(no change)"
  '';
  differs = pkgs.writeShellScript "ps-access-differs" ''! ${same} "$1"'';
in
{
  options.services.ps-access = {
    enable = lib.mkEnableOption "PlayStation Access Controller support";
    package = lib.mkOption {
      type = lib.types.package;
      description = "The ps-access package. Its captures directory must link to /var/lib/ps-access.";
    };
    profile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Profile JSON to apply when the controller is plugged in. Null only sets up access.";
    };
    slot = lib.mkOption {
      type = lib.types.ints.between 1 3;
      default = 1;
      description = "On-device profile slot that the profile is written to.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ cfg.package ];

    # A package, not services.udev.extraRules: those go in 99-local.rules, which is too late
    # for the uaccess tag.
    services.udev.packages = [
      (pkgs.writeTextDir "lib/udev/rules.d/70-ps-access.rules" (
        ''
          ${match}, TAG+="uaccess"
        ''
        + lib.optionalString (cfg.profile != null) ''
          ACTION=="add", ${match}, TAG+="systemd", ENV{SYSTEMD_WANTS}+="ps-access-apply@%k.service"
        ''
      ))
    ];

    systemd.services."ps-access-apply@" = lib.mkIf (cfg.profile != null) {
      description = "Apply a PlayStation Access Controller profile (%I)";
      serviceConfig = {
        Type = "oneshot";
        StateDirectory = "ps-access"; # the backups taken before each write
        ExecCondition = "${differs} %I"; # already as wanted: skip
        ExecStart = "${lib.getExe cfg.package} apply ${cfg.profile} ${toString cfg.slot} --device /dev/%I";
        ExecStartPost = "${same} %I"; # apply does not compare after writing, so a mismatch fails here
        TimeoutStartSec = 30;
      };
    };
  };
}
