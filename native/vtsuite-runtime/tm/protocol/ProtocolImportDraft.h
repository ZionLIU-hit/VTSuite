#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QString>

class ProtocolImportDraft
{
public:
    bool loadFromFile(const QString& filePath, QString* error);
    bool loadFromJson(const QJsonObject& object, QString* error);
    bool saveToFile(const QString& filePath, QString* error) const;
    bool toFormalProtocol(QJsonObject* protocol, QString* error) const;
    bool writeProtocolFile(const QString& filePath, QString* error) const;

    void clear();
    bool isValid() const { return !draftId_.isEmpty() && !protocol_.isEmpty(); }
    bool hasErrors() const;
    bool confirmed() const { return confirmed_; }
    bool confirm(QString* error);

    QString draftId() const { return draftId_; }
    QString sourceDocument() const { return sourceDocument_; }
    QJsonObject protocol() const { return protocol_; }
    QJsonArray tables() const { return document_.value(QStringLiteral("tables")).toArray(); }
    QJsonArray issues() const { return issues_; }
    QJsonObject statistics() const { return statistics_; }
    QJsonObject toJson() const { return document_; }
    bool updateTelemetryDefinition(int sourceTableIndex, int sourceRowIndex,
                                   const QJsonObject& fields, QString* error,
                                   const QString& telemetryId = {});
    bool updateTelemetryDefinitions(const QJsonArray& updates, QString* error);
    bool replaceProtocol(const QJsonObject& protocol, QString* error);
    bool remapTableFields(int sourceTableIndex, const QJsonObject& fieldToColumn,
                          QString* error);

private:
    QJsonObject document_;
    QString draftId_;
    QString sourceDocument_;
    QJsonObject protocol_;
    QJsonArray issues_;
    QJsonObject statistics_;
    bool confirmed_ = false;

    void rebuildValidation();
};
