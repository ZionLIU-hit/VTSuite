#pragma once
#include "MonitoringProfile.h"
#include <QStringList>
#include <QByteArray>

class TelemetryStore;
struct MonitoringTemplate {
    QString templateId, name, description, folder, createdAt, updatedAt;
    QJsonObject sourceProtocol;
    MonitoringProfile profile;
};
// The edit token contains the actual file read for the independent draft.
// Saving compares bytes, so external edits cannot be silently overwritten.
struct MonitoringTemplateNameMatch { QString templateId, name, folder; bool sameFolder = false; };
struct MonitoringTemplateEditToken { QString templateId, path; QByteArray contents; };
struct MonitoringTelemetryReference { QString id, name; };
struct MonitoringReferenceResolution {
    MonitoringTelemetryReference reference;
    QString resolvedId, resolvedName, issue;
    bool byName = false;
};
QVector<MonitoringTelemetryReference> monitoringTemplateReferences(const MonitoringProfile& profile);
QVector<MonitoringReferenceResolution> resolveMonitoringReferences(
    const MonitoringProfile& profile, const TelemetryStore* telemetry);
MonitoringProfile instantiateMonitoringTemplate(const MonitoringTemplate& value,
    const TelemetryStore* telemetry, const QJsonObject& binding, const QString& name);
// Appends independent copies in template/group order. Profile settings remain unchanged.
// Missing or incompatible telemetry is retained and reported in unresolved_telemetry.
bool composeMonitoringTemplates(MonitoringProfile* target,
    const QVector<MonitoringTemplate>& values, const TelemetryStore* telemetry,
    QString* error = nullptr);
MonitoringProfile monitoringProfileForTemplateUpdate(const MonitoringProfile& source, const MonitoringTemplate& target);
QString monitoringIntervalSummary(const MonitoringRule& rule);
QString monitoringRequirementSummary(const MonitoringRule& rule);

class MonitoringTemplateStore {
public:
    explicit MonitoringTemplateStore(QString directory);
    QString directory() const { return directory_; }
    QVector<MonitoringTemplate> templates(QString* error = nullptr) const;
    QVector<MonitoringTemplateNameMatch> nameMatches(const QString& name, const QString& folder,
        const QString& excludedTemplateId = {}, QString* error = nullptr) const;
    bool load(const QString& id, MonitoringTemplate* value, QString* error = nullptr) const;
    bool loadFile(const QString& path, MonitoringTemplate* value, QString* error = nullptr) const;
    bool loadForEdit(const QString& id, MonitoringTemplate* value,
                     MonitoringTemplateEditToken* token, QString* error = nullptr) const;
    bool saveEdited(MonitoringTemplate value, const MonitoringTemplateEditToken& token,
                    QString* error = nullptr) const;
    bool save(MonitoringTemplate value, QString* error = nullptr) const;
    bool exportFile(const QString& id, const QString& path, QString* error = nullptr) const;
    bool remove(const QString& id, QString* error = nullptr) const;
    QStringList folders() const;
    bool addFolder(const QString& name, QString* error = nullptr) const;
    bool renameFolder(const QString& before, const QString& after, QString* error = nullptr) const;
    bool removeFolder(const QString& name, QString* error = nullptr) const;
private:
    QVector<QString> filePathsForId(const QString& id) const;
    bool saveFolders(const QStringList& values, QString* error) const;
    QString directory_;
};
