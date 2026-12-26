#pragma once
#include "EventStore.h"
#include "ResourceScope.h"
#include "core/ArtifactService.h"
#include "core/CommandValueStore.h"
#include "core/CommandDecoder.h"
#include "core/ProtocolService.h"
#include "memory/MemorySymbols.h"
#include <map>
#include <QLockFile>
#include <memory>
#include <functional>
namespace vtsuite {
class DispatchStop;
struct ProtocolDocument {
  QString modelId;
  QString resourceId;
  QString path;
  QString version;
  QString sourceFormat;
  QStringList warnings;
  QJsonObject libraryMetadata;
  QStringList categories;
  QList<vtc::CommandDefinition> commands;
};
struct TcModel {
  QString id;
  QString directory;
  QString catalogPath;
  bool reconcileMetadata = true;
  vtc::CommandCatalog catalog;
  vtc::MemorySymbolService memory;
  std::shared_ptr<vtc::CommandValueStore> commandValues;
  QString firmwareResourceId;
  QString firmwareVersion;
  QString firmwareSearchStamp;
  vtc::SymbolSearch symbolSearch;
  QJsonObject interfaceConfigurations;
  std::map<QString, ProtocolDocument> documents;
  std::map<QString, QJsonObject> protocolUploads;
};
QJsonObject withProtocolRemarks(QJsonObject decoded, const ProtocolDocument& document);
vtc::SymbolDescriptor uniqueFirmwareSymbol(const QList<vtc::SymbolDescriptor>& symbols, const QJsonObject& selector);
class TcService final {
public:
  using DatagramWriter = std::function<qint64(const QByteArray&, const QString&, quint16, QString*)>;
  TcService(QString stateDirectory, EventStore& events, QString operatorSecret, DatagramWriter writer = {}, bool communicationEnabled = true);
  bool communicationEnabled() const { return communicationEnabled_; }
  void requireCommunication() const;
  // Runtime supplies one common local control domain across DSH profiles.
  void setControlDirectory(const QString& directory) { controlDirectory_ = directory; }
  std::shared_ptr<QLockFile> claimControl();
  QJsonObject call(const QString& method, const QJsonObject& parameters);
  // In-process test integration. Frozen dispatch is not registered as an RPC.
  QJsonObject previewForTesting(const QJsonObject& parameters);
  QJsonObject refreshTestingBin(const ResourceScope& scope, QJsonObject command);
  void checkFrozenForTesting(const ResourceScope& scope, const QJsonObject& frozen, bool checkResources);
  QJsonObject sendFrozenForTesting(const ResourceScope& scope, const QJsonObject& frozen,
                                   const QString& runId, const QString& stepId, const QJsonObject& recordingContext = {},
                                   DispatchStop* stop = nullptr);
private:
  struct PreparedDatagram {
    QByteArray payload, bytes;
    QString target, semantics, sourcePath, sourceVersion, protocolVersion, commandName, commandId;
    QJsonObject input, parameters, configuration;
    QJsonArray datagramSizes;
    QString bNumber;
  };
  PreparedDatagram prepareDatagram(const QJsonObject& parameters, const ResourceScope& scope, TcModel& model,
                                   QJsonArray* fields = nullptr);
  QJsonObject currentTestingInterface(const ResourceScope& scope, const QString& target, const QString& interfaceId) const;
  TcModel& model(const ResourceScope& scope);
  ProtocolDocument& document(TcModel& model, const ResourceScope& scope, const QString& resourceId, bool reload = false);
  void activate(TcModel& model, const ProtocolDocument& document);
  QJsonObject protocol(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  static QJsonObject singleSceneSnapshot(const ProtocolDocument& doc, const QString& commandId,
                                         const QJsonObject& parameters, const QString& digest);
  QJsonObject composition(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QJsonObject command(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QByteArray workingBin(const QString& modelId, const QString& rid, const QString& file, const QJsonObject& meta, qint64 limit) const;
  QJsonObject editBin(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QByteArrayList validateEditInterface(const QString& model, const QJsonObject& meta, const QByteArray& bytes,
                                        const QString& id, const QString& revision, bool injection = false) const;
  QJsonObject bin(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QJsonObject artifact(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QJsonObject memory(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QJsonObject interfaces(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  QJsonObject interfaceConfiguration(const QString& modelId, const QString& targetType) const;
  QJsonObject send(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& model);
  vtc::PreviewResult preview(TcModel& model, const ResourceScope& scope, const QJsonObject& p);
  QJsonObject previewJson(const vtc::PreviewResult& result, const ProtocolDocument& document, int offset = 0, int length = 4096) const;
  void patchEditedBinMetadata(QJsonObject& meta, const QJsonObject& input, const QString& rid,
      const QString& file, const ResourceScope& scope, const QString& hash) const;
  QJsonObject generatedIdentity(const ResourceScope& scope, const QJsonObject& requested, const QString& commandId,
                                const QString& name, const QString& category, const QString& outputPath) const;
  QJsonArray generate(TcModel& model, const QList<vtc::GeneratedMemoryCommand>& commands, const ProtocolDocument& doc, const ResourceScope& scope, const QString& sourceType, const QString& targetType = {}, const QJsonObject& saveTo = {});
  void reconcileMetadata(TcModel& model);
  QJsonObject getState(const QString& modelId, const QString& key) const;
  void putState(const QString& modelId, const QString& key, const QJsonObject& value);
  void event(const ResourceScope& scope, const QString& type, const QString& status, const QString& summary, QJsonObject details = {});
  QString stateDirectory_;
  QString controlDirectory_;
  std::weak_ptr<QLockFile> control_;
  EventStore& events_;
  QString operatorSecret_;
  DatagramWriter datagramWriter_;
  const bool communicationEnabled_;
  std::map<QString, std::unique_ptr<TcModel>> models_;
};
}
