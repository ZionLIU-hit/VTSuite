#include "TcService.h"
#include "RuntimeError.h"
#include <QtTest>
using namespace vtsuite;
class SymbolIdentityTest final : public QObject {
  Q_OBJECT
private slots:
  void duplicateQualifiedNamesRequireAnExplicitUniqueId() {
    vtc::SymbolDescriptor first; first.id = 11; first.name = "counter"; first.qualifiedName = "counter"; first.address = 0x1000;
    auto second = first; second.id = 22; second.address = 0x2000;
    const QList<vtc::SymbolDescriptor> symbols{first, second};
    try { uniqueFirmwareSymbol(symbols, {{"qualifiedName", "counter"}}); QFAIL("Ambiguous symbols must not select the first row"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, QStringLiteral("SYMBOL_AMBIGUOUS")); }
    QCOMPARE(uniqueFirmwareSymbol(symbols, {{"symbolId", 22}, {"qualifiedName", "counter"}}).address, quint64(0x2000));
    try { uniqueFirmwareSymbol(symbols, {{"symbolId", 22}, {"qualifiedName", "other"}}); QFAIL("ID and name must agree"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, QStringLiteral("SYMBOL_NOT_FOUND")); }
    try { uniqueFirmwareSymbol(symbols, {}); QFAIL("An empty selector must not match"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, QStringLiteral("SYMBOL_NOT_FOUND")); }
  }
};
QTEST_GUILESS_MAIN(SymbolIdentityTest)
#include "test_symbol_identity.moc"
