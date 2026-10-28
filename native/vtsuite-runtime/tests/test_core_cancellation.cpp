#include "core/OperationControl.h"
#include "memory/DwarfParser.h"
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QTemporaryDir>
#include <QTest>
#include <stdexcept>
namespace { int checkpoints = 0; void stopParsing() { if (++checkpoints == 10) throw std::runtime_error("controlled cancellation"); } }
class CoreCancellationTest final : public QObject {
  Q_OBJECT
private slots:
  void dwarfCancellationClosesNativeHandleAndAllowsReparse() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto fixture = QDir::cleanPath(QCoreApplication::applicationDirPath() + "/../tests/fixtures/firmware_fixture.elf");
    const auto copy = temp.filePath("cancel.elf"); QVERIFY(QFile::copy(fixture, copy));
    vtc::memory_internal::DwarfImage parsed; QString error;
    { struct Restore { vtc::OperationCheckpoint old = vtc::operationCheckpoint; ~Restore() { vtc::operationCheckpoint = old; } } restore; checkpoints = 0; vtc::operationCheckpoint = &stopParsing; QVERIFY_EXCEPTION_THROWN(parsed.parse(copy, &error), std::runtime_error); }
    QVERIFY(checkpoints >= 10); QVERIFY(QFile::remove(copy)); QVERIFY(QFile::copy(fixture, copy));
    QVERIFY2(parsed.parse(copy, &error), qPrintable(error)); QVERIFY(!parsed.nodes.isEmpty());
  }
};
QTEST_GUILESS_MAIN(CoreCancellationTest)
#include "test_core_cancellation.moc"
