{
  description = "A basic flake for my devlog";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { nixpkgs, ... }:
    let
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs nixpkgs.lib.systems.flakeExposed (
          system: f (import nixpkgs { inherit system; })
        );

      # node_modules for the Vite builder (builder/), vendored from
      # builder/pnpm-lock.yaml.
      #
      # After bumping deps: run `pnpm install` in builder/, set the `hash` below
      # to `lib.fakeHash`, run `nix build`, and copy the `got:` hash.
      nodeModulesFor =
        pkgs:
        pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
          pname = "devlog-node-deps";
          version = "0";
          src = pkgs.lib.cleanSourceWith {
            src = ./builder;
            filter =
              path: _type:
              let
                b = baseNameOf path;
              in
              b == "package.json" || b == "pnpm-lock.yaml";
          };
          pnpmDeps = pkgs.fetchPnpmDeps {
            inherit (finalAttrs) pname version src;
            pnpm = pkgs.pnpm_12;
            fetcherVersion = 5;
            hash = "sha256-wEuZpwwn5NrWL9J/XgAmT4DcTNAN9FisFJRh53Tnii0=";
          };
          nativeBuildInputs = [
            pkgs.nodejs
            pkgs.pnpm_12
            pkgs.pnpmConfigHook
          ];
          dontBuild = true;
          # We only want node_modules, not a packaged/installed app.
          installPhase = ''
            runHook preInstall
            mkdir -p "$out"
            cp -r node_modules "$out/node_modules"
            runHook postInstall
          '';
        });

      # Everything `just build` shells out to. Single source of truth, shared by
      # the hermetic package build (runtimeInputs) and the devShell, so the two
      # can't drift. The build is a Vite project (builder/) bundled by `vite build`
      # and run under bun, so no separate node is needed; no Emacs. ffmpeg
      # extracts each video's poster. mermaid-cli renders the mermaid blocks; it
      # brings Chromium on Linux and uses the installed Chrome on macOS.
      buildToolsFor =
        pkgs:
        with pkgs;
        [
          bun
          ffmpeg-headless
          just
          mermaid-cli
        ];

      buildCommandFor =
        pkgs:
        let
          nodeModules = nodeModulesFor pkgs;
        in
        pkgs.writeShellApplication {
          name = "build-command";
          runtimeInputs = buildToolsFor pkgs;
          text = ''
            [ -e builder/node_modules ] || ln -sfn ${nodeModules}/node_modules builder/node_modules
            # CI=1: strict (fail on unknown language / KaTeX error / uncached card)
            CI=1 just build
          '';
        };

      linkcardCmdFor =
        pkgs:
        let
          nodeModules = nodeModulesFor pkgs;
        in
        pkgs.writeShellApplication {
          name = "linkcard";
          runtimeInputs = [ pkgs.bun ];
          text = ''
            [ -e builder/node_modules ] || ln -sfn ${nodeModules}/node_modules builder/node_modules
            ( cd builder && bun run linkcards "$@" )
          '';
        };
    in
    {
      apps = forAllSystems (pkgs: {
        build = {
          type = "app";
          program = "${buildCommandFor pkgs}/bin/build-command";
        };
        linkcard = {
          type = "app";
          program = "${linkcardCmdFor pkgs}/bin/linkcard";
        };
      });
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          # hk.pkl's git hooks run the locked tools from builder/node_modules
          # (the nix-vendored copy when absent), since type-aware oxlint needs
          # the builder's deps anyway.
          shellHook = ''
            [ -e builder/node_modules ] || ln -sfn ${nodeModulesFor pkgs}/node_modules builder/node_modules
            hk install >/dev/null
          '';
          packages =
            buildToolsFor pkgs
            ++ (with pkgs; [
              # dev-only tooling (not needed by the hermetic build)
              pnpm_12 # installs builder/ and scripts/a11y/ deps
              hk # git hooks (hk.pkl)
              pinact
              watchexec
              zizmor
              imagemagick # to-webp.ts
              libwebp # to-webp.ts
            ]);
        };
      });
      packages = forAllSystems (pkgs: rec {
        default = devlog;
        devlog = pkgs.stdenvNoCC.mkDerivation {
          name = "devlog";
          src = ./.;
          nativeBuildInputs = [
            (buildCommandFor pkgs)
          ];
          # Chromium can't nest its own sandbox in nix's.
          MERMAID_PUPPETEER_CONFIG = pkgs.writeText "puppeteer.json" (
            builtins.toJSON { args = [ "--no-sandbox" ]; }
          );
          # The nix sandbox has no fonts, and mermaid sizes its boxes by measuring text.
          FONTCONFIG_FILE = pkgs.makeFontsConf {
            fontDirectories = [
              pkgs.dejavu_fonts
              pkgs.noto-fonts-cjk-sans
            ];
          };
          buildPhase = ''
            export HOME="$(mktemp -d)"
            build-command
          '';
          installPhase = ''
            mkdir -p "$out"
            mv out "$out/out"
          '';
        };
      });
    };
}
