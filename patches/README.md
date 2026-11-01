# Third-party package patches

These patches modify @linxin666/dsh-client-ui-git-graph 0.4.6 and the embedded Git client in @linxin666/dsh-web-all 0.4.6, from https://github.com/zhu1090093659/dsh-web (Apache-2.0). Original package source comments and ownership are retained. DSH-WEB-LICENSE.txt contains the upstream license.

Changes by VTSuite: unborn branch naming, immediate loading/error UI, read-only branch request deadline, and DSH 0.2.1 theme tokens. Sources and shipped JavaScript are both patched. No Git mutation or permission guard is removed. Apply using the official pnpm patchedDependencies mechanism through scripts/Repair-DSHGitPicker.ps1; do not edit the shared pnpm store in place.
