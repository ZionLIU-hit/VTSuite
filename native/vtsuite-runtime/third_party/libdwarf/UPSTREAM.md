# libdwarf source pin

- Upstream: https://github.com/davea42/libdwarf-code
- Release tag: `v2.3.3`
- Peeled commit: `1c267616a4c8dc46b3380f0be4296ff8767bdfbb`
- Source archive: https://github.com/davea42/libdwarf-code/archive/refs/tags/v2.3.3.tar.gz
- Vendored archive: `libdwarf-code-v2.3.3.tar.gz`

CMake extracts the pinned source archive into the build tree. A clean checkout
does not need network access for this dependency.

The upstream `COPYING` file states that the libdwarf library is LGPL-2.1 with
some two-clause BSD files. The GPL-2.0 `dwarfdump` utility is excluded from the
VTC build. The complete upstream source archive, including its copyright and
license files, is retained unchanged.
