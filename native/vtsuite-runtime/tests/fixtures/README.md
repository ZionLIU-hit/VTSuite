# Memory parser fixtures

`firmware_fixture.elf` combines the C arrays in `firmware_fixture.c` with the
Fortran arrays in `firmware_fixture.f90`. It is a 32-bit little-endian ARM ELF
used by the memory SymbolDB tests.

The C fixture covers nested typedef/qualifier chains, a 6-by-3 array represented
by multiple subranges, and an array nested in a structure. The Fortran fixture
covers one array DIE with multiple subranges, negative lower bounds, and
column-major addresses.

Regenerate it with Arm GNU Toolchain 14.2.Rel1. Keep all compiler outputs in a
build directory so the test tree contains only the source fixtures and ELF:

```powershell
$build = Join-Path $env:TEMP 'vtc-memory-fixture'
New-Item -ItemType Directory -Force $build | Out-Null
arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -mfloat-abi=soft -march=armv7-m `
  -g -gdwarf-4 -O0 -ffreestanding -fno-common -c firmware_fixture.c `
  -o (Join-Path $build 'firmware_fixture_c.o')
arm-none-eabi-gfortran -mcpu=cortex-m3 -mthumb -mfloat-abi=soft -march=armv7-m `
  -g -gdwarf-4 -O0 -J $build -c firmware_fixture.f90 `
  -o (Join-Path $build 'firmware_fixture_f.o')
arm-none-eabi-gcc -nostdlib -mcpu=cortex-m3 -mthumb -mfloat-abi=soft `
  -march=armv7-m '-Wl,--build-id=none' '-Wl,-Ttext=0x08000000' `
  '-Wl,-Tdata=0x20000000' '-Wl,--entry=main' `
  -o (Join-Path $build 'firmware_fixture.elf') `
  (Join-Path $build 'firmware_fixture_c.o') `
  (Join-Path $build 'firmware_fixture_f.o')
Copy-Item (Join-Path $build 'firmware_fixture.elf') .\firmware_fixture.elf -Force
```

## Telemetry import diagnostics

`tm-import-diagnostics-202-warnings-xml.xml` is an import-review fixture with
204 telemetry rows, 202 missing-description warnings, and a late duplicate
`TM1` error at zero-based source row 202. The XML keeps physical line and
column information for the duplicate. `tm-import-diagnostics-202-warnings.json`
is a valid JSON companion whose 202 unclassified rows produce warnings when
validated; clear the last row's name in the editor to create an error.

Manual DSH flow: import the XML fixture into a test model. Select the error
filter and search for `TM1`; its location should show source row 203 in the
editor's one-based display and the XML line/column. Select the warning filter,
search `DESCRIPTION_MISSING`, then advance pages; the full matching total must
remain 202. Without fixing the duplicate, continue from the warning view and
confirm that the save dialog stays blocked. Use “定位并编辑” on the duplicate,
change its ID to a unique value, apply, and validate again: errors should fall
to zero while all 202 warnings remain. The import then requires the explicit
warning acknowledgement before opening the save dialog.

## GUI short Float32 and formula round trip

`tm-gui-short-float32.xml` is an import-editor acceptance fixture with 3, 7,
16, 24, 31, and 32 bit Float32 fields in both byte orders, a following-byte
sentinel, an arithmetic formula, and an enum. `tm-gui-short-float32.packet.hex`
contains the 34-byte synthetic UDP datagram for it.

Import the XML through the DSH telemetry editor, save and register it as a
normal protocol, then add that protocol as a source of a test protocol set.
Load the set and bind its source to a loopback UDP receiver. The Float32
fields should expose these right-aligned IEEE-754 raw bit patterns after
short-field padding:

| Telemetry ID | Width | Endian | Expected raw IEEE-754 bits |
| --- | ---: | --- | --- |
| BE003 | 3 | Big | `0x00000005` |
| BE007 | 7 | Big | `0x00000053` |
| BE016 | 16 | Big | `0x00003F80` |
| BE024 | 24 | Big | `0x003F8000` |
| BE031 | 31 | Big | `0x3F800000` |
| BE032 | 32 | Big | `0x40400000` |
| LE003 | 3 | Little | `0x00000005` |
| LE007 | 7 | Little | `0x00000053` |
| LE016 | 16 | Little | `0x00003F80` |
| LE024 | 24 | Little | `0x003F8000` |
| LE031 | 31 | Little | `0x3F800000` |
| LE032 | 32 | Little | `0x40400000` |

The adjacent `NEXT` byte remains `0xA7`. The formula input is `0x1234`, so
`FORMULA001` has raw value 4660 and engineering value 9321. `ENUM001` displays
the label `有效` with status code 1. This GUI-import fixture complements the
Runtime-level sparse-position cases in `tm-host-native.test.ts`.
