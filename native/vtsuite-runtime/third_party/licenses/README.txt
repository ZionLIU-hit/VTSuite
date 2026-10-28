Native components distributed by VTSuite

Qt Core/Network/Sql and qsqlite: Qt 6.11.1, dynamically linked, LGPL-3.0.
Unmodified corresponding Qt source: https://download.qt.io/archive/qt/6.11/6.11.1/submodules/qtbase-everywhere-src-6.11.1.tar.xz
Replaceable DLLs and Qt plugin files are beside the runtime executable. The runtime does not load Qt Gui or Widgets.

MinGW GCC 13.1 runtime DLLs: GPL with GCC Runtime Library Exception (COPYING.RUNTIME).
Corresponding toolchain sources: https://github.com/niXman/mingw-builds-binaries/releases

libdwarf 2.3.3: statically linked from the included upstream source archive; see libdwarf licenses and native/vtsuite-runtime/third_party/libdwarf/UPSTREAM.md in the source repository.
Zlib: Qt's static ZlibPrivate component. See ZLIB.txt.
SQLite: Qt SQLite driver, SQLite public domain.

VTSuite Runtime source and rebuild instructions are included in the VTSuite source repository. No restriction is imposed on replacing LGPL components or reverse engineering for debugging such modifications.
