{
  description = "A basic flake for my devlog";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    git-hooks = {
      url = "github:cachix/git-hooks.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { nixpkgs, git-hooks, ... }:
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
            hash = "sha256-G1R1mmwDvImNygxqu4xzxAY22PVaymDG3N43omYoOMQ=";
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
      # extracts each video's poster.
      buildToolsFor =
        pkgs:
        with pkgs;
        [
          bun
          ffmpeg-headless
          just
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

      # pre-commit: oxfmt + oxlint + tsc over builder/ and src/style/*.ts, check only
      # (never rewrites the staged files), and css-types, which regenerates the
      # CSS-module typings (a changed typing fails the commit until it is
      # staged). Installed by entering the devShell; also a flake check.
      # Runs the locked tools from builder/node_modules (the nix-vendored copy
      # when absent), since type-aware oxlint needs the builder's deps anyway.
      preCommitFor =
        pkgs:
        let
          nodeModules = nodeModulesFor pkgs;
          builderHook =
            name: script:
            pkgs.writeShellApplication {
              name = "pre-commit-${name}";
              runtimeInputs = [ pkgs.bun ];
              text = ''
                [ -e builder/node_modules ] || ln -sfn ${nodeModules}/node_modules builder/node_modules
                cd builder && bun run ${script}
              '';
            };
          hook = name: script: {
            enable = true;
            name = "${name} (check only)";
            entry = "${builderHook name script}/bin/pre-commit-${name}";
            files = "^(builder/|src/style/.*\\.(ts|json)$)";
            pass_filenames = false;
          };
        in
        git-hooks.lib.${pkgs.stdenv.hostPlatform.system}.run {
          src = ./.;
          hooks = {
            css-types = hook "css-types" "css-types" // {
              name = "css-types (regenerate)";
              files = "^builder/src/styles/";
            };
            oxfmt = hook "oxfmt" "fmt:check";
            oxlint = hook "oxlint" "lint";
            tsc = hook "tsc" "typecheck";
          };
        };
    in
    {
      checks = forAllSystems (pkgs: {
        pre-commit = preCommitFor pkgs;
      });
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
          inherit (preCommitFor pkgs) shellHook;
          packages =
            buildToolsFor pkgs
            ++ (with pkgs; [
              # dev-only tooling (not needed by the hermetic build)
              pnpm_12 # installs builder/ and scripts/a11y/ deps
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
