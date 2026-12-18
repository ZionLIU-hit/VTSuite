#pragma once
#include <QCache>
#include <QHostAddress>
#include <QUdpSocket>
#include <memory>

namespace vtsuite {
// Owned by the runtime's TcService, shared by manual and frozen sends.
// Keep inactive destinations bounded even if an interface is edited repeatedly.
template<class Socket = QUdpSocket>
auto makeTcUdpWriter() {
  using Sockets = QCache<QPair<QHostAddress, quint16>, Socket>;
  return [sockets = std::make_shared<Sockets>(32)](
      const QByteArray& bytes, const QString& host, quint16 port, QString* error) -> qint64 {
    const auto endpoint = qMakePair(QHostAddress(host), port);
    auto* socket = sockets->object(endpoint);
    if (!socket) {
      socket = new Socket;
      sockets->insert(endpoint, socket);
    }
    const auto written = socket->writeDatagram(bytes, endpoint.first, port);
    if (written != bytes.size()) {
      if (error) *error = socket->errorString();
      sockets->remove(endpoint); // Reopen only on a later request. Never replay.
    }
    return written;
  };
}
}
