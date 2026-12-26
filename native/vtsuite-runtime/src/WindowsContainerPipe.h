#pragma once

// In an AppContainer the access check requires both a user and a package
// grant. Qt's UserAccessOption grants only the former. Keep ordinary Windows
// hosts on QLocalServer; never fall back to a public/default pipe ACL.
#include "RuntimeError.h"
#include <QLocalSocket>
#include <QWinEventNotifier>
#include <windows.h>
#include <sddl.h>
#include <functional>
#include <memory>

namespace vtsuite {
class WindowsContainerPipe final : public QObject {
  struct Handle {
    HANDLE value = nullptr;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    Handle() = default;
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
  };

  static void check(bool ok, const char* operation) {
    if (ok) return;
    const DWORD error = GetLastError();
    throw RuntimeError("IPC_LISTEN_FAILED",
      QString("AppContainer %1 failed (Win32 %2)").arg(QLatin1String(operation)).arg(error));
  }

  static QByteArray tokenInfo(HANDLE token, TOKEN_INFORMATION_CLASS kind) {
    DWORD size = 0;
    GetTokenInformation(token, kind, nullptr, 0, &size);
    check(size > 0, "token size");
    QByteArray buffer(size, Qt::Uninitialized);
    check(GetTokenInformation(token, kind, buffer.data(), size, &size), "token info");
    return buffer;
  }

  static QString sidText(PSID sid) {
    LPWSTR value = nullptr;
    check(sid && ConvertSidToStringSidW(sid, &value), "SID");
    const auto text = QString::fromWCharArray(value);
    LocalFree(value);
    return text;
  }

  Handle pipe_, event_;
  OVERLAPPED connectOp_{};
  QWinEventNotifier* notifier_ = nullptr;
  bool pending_ = false;
  DWORD hostPid_;
  std::function<void(QLocalSocket*)> accept_;

  void connected() {
    notifier_->setEnabled(false);
    DWORD bytes = 0;
    const bool ok = !pending_ || GetOverlappedResult(pipe_.value, &connectOp_, &bytes, FALSE);
    pending_ = false;
    ULONG client = 0;
    if (!ok || !GetNamedPipeClientProcessId(pipe_.value, &client) || client != hostPid_) {
      // No other process may consume this instance, even in the same package.
      DisconnectNamedPipe(pipe_.value);
      if (!beginConnect()) deleteLater();
      return;
    }
    auto* socket = new QLocalSocket(parent());
    if (!socket->setSocketDescriptor(reinterpret_cast<qintptr>(pipe_.value))) {
      delete socket;
    } else {
      pipe_.value = nullptr; // QLocalSocket owns the connected handle.
      accept_(socket);
    }
    deleteLater();
  }

  bool beginConnect() {
    ResetEvent(event_.value);
    connectOp_ = {};
    connectOp_.hEvent = event_.value;
    if (!ConnectNamedPipe(pipe_.value, &connectOp_)) {
      const DWORD error = GetLastError();
      if (error == ERROR_IO_PENDING) pending_ = true;
      else if (error != ERROR_PIPE_CONNECTED) return false;
    }
    if (!pending_) SetEvent(event_.value);
    notifier_->setEnabled(true);
    return true;
  }

  WindowsContainerPipe(QObject* owner, DWORD pid, std::function<void(QLocalSocket*)> accept)
    : QObject(owner), hostPid_(pid), accept_(std::move(accept)) {}

public:
  ~WindowsContainerPipe() override {
    if (notifier_) notifier_->setEnabled(false);
    if (pending_) {
      CancelIoEx(pipe_.value, &connectOp_);
      DWORD bytes = 0;
      GetOverlappedResult(pipe_.value, &connectOp_, &bytes, TRUE);
    }
  }

  static bool listenIfNeeded(QObject* owner, const QString& name, DWORD pid,
                             std::function<void(QLocalSocket*)> accept) {
    Handle token;
    check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value), "OpenProcessToken");
    DWORD contained = 0, size = 0;
    check(GetTokenInformation(token.value, TokenIsAppContainer, &contained,
                              sizeof(contained), &size), "TokenIsAppContainer");
    if (!contained) return false;
    const auto user = tokenInfo(token.value, TokenUser);
    const auto app = tokenInfo(token.value, TokenAppContainerSid);
    const auto userSid = sidText(reinterpret_cast<const TOKEN_USER*>(user.constData())->User.Sid);
    const auto appSid = sidText(reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(app.constData())->TokenAppContainer);
    const auto acl = QStringLiteral("D:P(A;;GA;;;%1)(A;;GA;;;%2)").arg(userSid, appSid);
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
      reinterpret_cast<LPCWSTR>(acl.utf16()), SDDL_REVISION_1, &descriptor, nullptr), "pipe DACL");
    std::unique_ptr<void, decltype(&LocalFree)> sd(descriptor, LocalFree);
    SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), descriptor, FALSE};
    const auto full = QStringLiteral("\\\\.\\pipe\\") + name;
    auto listener = std::unique_ptr<WindowsContainerPipe>(new WindowsContainerPipe(owner, pid, std::move(accept)));
    listener->pipe_.value = CreateNamedPipeW(reinterpret_cast<LPCWSTR>(full.utf16()),
      PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      1, 65536, 65536, 0, &security);
    check(listener->pipe_.value != INVALID_HANDLE_VALUE, "CreateNamedPipe");
    listener->event_.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    check(listener->event_.value != nullptr, "CreateEvent");
    listener->notifier_ = new QWinEventNotifier(listener->event_.value, listener.get());
    connect(listener->notifier_, &QWinEventNotifier::activated, listener.get(), &WindowsContainerPipe::connected);
    check(listener->beginConnect(), "ConnectNamedPipe");
    listener.release(); // Lifetime bounded by the owning server.
    return true;
  }
};
} // namespace vtsuite
