#include "RpcServer.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include "TestService.h"
#include "RuntimeLog.h"
#include <QCoreApplication>
#include <QDir>
#include <QJsonDocument>
#include <QLockFile>
#include <QStandardPaths>
#include <QTimer>
#include <iostream>
#ifdef Q_OS_WIN
#include <windows.h>
#endif
int main(int argc, char** argv) {
  QCoreApplication app(argc, argv);
  QCoreApplication::setApplicationName("VTSuite Runtime");
  QCoreApplication::setApplicationVersion(VTSUITE_RUNTIME_VERSION);
  if (app.arguments().contains("--version")) { std::cout << VTSUITE_RUNTIME_VERSION << std::endl; return 0; }
  try {
    std::string input; input.reserve(4096);
    for (char c; std::cin.get(c) && c != '\n';) { input.push_back(c); vtsuite::require(input.size() <= 16384, "BOOTSTRAP_TOO_LARGE", "引导信息超出限制。"); }
    const auto b = QJsonDocument::fromJson(QByteArray::fromStdString(input)).object();
    const auto stateDirectory = b.value("stateDirectory").toString();
    vtsuite::require(QDir::isAbsolutePath(stateDirectory) && b.value("token").toString().size() >= 48 && !b.value("profileId").toString().isEmpty() && !b.value("socketName").toString().isEmpty(), "BOOTSTRAP_INVALID", "Runtime 引导配置无效。");
    vtsuite::require(QDir().mkpath(stateDirectory), "STATE_DIRECTORY_ERROR", "无法创建状态目录。");
    QLockFile lock(QDir(stateDirectory).filePath("runtime.lock")); lock.setStaleLockTime(0);
    vtsuite::require(lock.tryLock(0), "RUNTIME_ALREADY_RUNNING", "同一 Profile 已有 Runtime。");
    vtsuite::RuntimeLog log(stateDirectory, b.value("parentPid").toInteger());
    std::weak_ptr<vtsuite::TcService> sharedTc;
    std::weak_ptr<vtsuite::TmService> sharedTm;
    vtsuite::RpcServer server(b);
    const auto operatorSecret = b.value("operatorSecret").toString();
    const bool tcEnabled = b.value("tcEnabled").toBool();
    const bool tmEnabled = b.value("tmEnabled").toBool(true);
    // An older host only supplies tcEnabled/tmEnabled. Keep its original Core
    // registration contract; never enable a transport via a Core flag.
    const bool tcCore = b.value("tcCoreEnabled").toBool(tcEnabled);
    const bool tmCore = b.value("tmCoreEnabled").toBool(tmEnabled);
    const auto getTc = [&](vtsuite::EventStore& events) {
      auto tc = sharedTc.lock();
      if (!tc) {
        tc = std::make_shared<vtsuite::TcService>(stateDirectory, events, operatorSecret, vtsuite::TcService::DatagramWriter{}, tcEnabled);
        const auto local = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation);
        vtsuite::require(!local.isEmpty(), "CONTROL_UNAVAILABLE", "无法确定本机控制权目录。");
        tc->setControlDirectory(QDir(local).filePath("VTSuite/runtime"));
        sharedTc = tc;
      }
      return tc;
    };
    const auto getTm = [&] {
      auto tm = sharedTm.lock();
      if (!tm) {
        tm = std::make_shared<vtsuite::TmService>(stateDirectory, [&server](QJsonObject event) { server.appendEvent(std::move(event)); }, tmEnabled);
        sharedTm = tm;
      }
      return tm;
    };
    if (tcCore) {
      vtsuite::require(operatorSecret.size() >= 48, "BOOTSTRAP_INVALID", "TC 人工授权通道未初始化。");
      server.registerCapabilityProvider("tc", "1.0", [getTc](vtsuite::EventStore& events) -> vtsuite::RpcHandler {
        return [tc = getTc(events)](const QString& method, const QJsonObject& params) { return tc->call(method, params); };
      });
    }
    if (tmCore) {
      server.registerCapabilityProvider("tm", "1.0", [getTm](vtsuite::EventStore&) -> vtsuite::RpcHandler {
        return [tm = getTm()](const QString& method, const QJsonObject& params) { return tm->call(method, params); };
      });
    }
    if (tcCore && tmCore && b.value("testEnabled").toBool(true)) {
      server.registerCapabilityProvider("test", "1.0", [getTc, getTm, operatorSecret, stop = server.dispatchStop()](vtsuite::EventStore& events) -> vtsuite::RpcHandler {
        auto tests = std::make_shared<vtsuite::TestService>(getTc(events), getTm(), events, operatorSecret, stop);
        return [tests](const QString& method, const QJsonObject& params) { return tests->call(method, params); };
      });
    }
    server.listen();
#ifdef Q_OS_WIN
    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, DWORD(b.value("parentPid").toDouble()));
    vtsuite::require(parent != nullptr, "PARENT_PROCESS_UNAVAILABLE", "无法监视 Runtime Host 生命周期。");
    QTimer parentWatch;
    QObject::connect(&parentWatch, &QTimer::timeout, &app, [&] { if (WaitForSingleObject(parent, 0) == WAIT_OBJECT_0) server.requestShutdown("parent-exited"); });
    parentWatch.start(1000);
#endif
    std::cout << "{\"state\":\"READY\",\"protocolVersion\":1}" << std::endl;
    const auto result = app.exec();
#ifdef Q_OS_WIN
    CloseHandle(parent);
#endif
    return result;
  } catch (const vtsuite::RuntimeError& e) { std::cerr << e.code.toStdString() << ": " << e.message.toStdString() << std::endl; return 1; }
  catch (const std::exception& e) { std::cerr << "RUNTIME_START_FAILED: " << e.what() << std::endl; return 1; }
}
