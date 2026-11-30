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
