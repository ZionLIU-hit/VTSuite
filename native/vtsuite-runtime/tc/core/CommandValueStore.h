#pragma once

#include <QJsonObject>
#include <QString>

namespace vtc {
struct CommandDefinition;
class CommandValueStore final {
public:
    bool configure(const QString &stateDirectory, QString *error = nullptr);
    QString loadError() const { return loadError_; }
    QJsonObject values(const QString &protocol, const CommandDefinition &command) const;
    bool put(const QString &protocol, const CommandDefinition &command,
             const QJsonObject &rawValues, QString *error = nullptr);
    bool clear(const QString &protocol, const QString &commandId, QString *error = nullptr);
private:
    bool save(QString *error);
    QString path_;
    QString loadError_;
    QJsonObject protocols_;
};
} // namespace vtc
