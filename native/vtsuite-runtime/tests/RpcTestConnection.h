#pragma once

#include "RpcServer.h"
#include <QLocalSocket>
#ifdef Q_OS_UNIX
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace vtsuite {
struct RpcTestConnection {
  static bool open(RpcServer& server, QLocalSocket& client) {
#ifdef Q_OS_UNIX
    // Exercise the same authenticated IPC handlers without a filesystem listener.
    int pair[2];
    if (::socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return false;
    if (!client.setSocketDescriptor(pair[0])) {
      ::close(pair[0]);
      ::close(pair[1]);
      return false;
    }
    auto* peer = new QLocalSocket(&server.server_);
    if (!peer->setSocketDescriptor(pair[1])) {
      ::close(pair[1]);
      delete peer;
      return false;
    }
    server.attachConnection(peer);
#else
    server.listen();
    client.connectToServer(server.bootstrap().value("socketName").toString());
#endif
    return true;
  }
};
} // namespace vtsuite
