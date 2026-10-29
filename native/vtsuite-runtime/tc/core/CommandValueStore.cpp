#include "core/CommandValueStore.h"
#include "core/CommandCore.h"
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QSaveFile>
#include <QSet>

namespace vtc {
bool CommandValueStore::configure(const QString &directory, QString *error) {
    const QString path = QDir(directory).filePath(QStringLiteral("state/command-values.json"));
    if (path == path_) { if (error) *error = loadError_; return loadError_.isEmpty(); }
    path_ = path; protocols_ = {}; loadError_.clear();
    QFile file(path_);
    if (!file.exists()) return true;
    if (!file.open(QIODevice::ReadOnly)) { loadError_ = file.errorString(); if (error) *error = loadError_; return false; }
    QJsonParseError parsed;
    const auto document = QJsonDocument::fromJson(file.readAll(), &parsed);
    if (parsed.error != QJsonParseError::NoError || !document.isObject()) {
        loadError_ = QStringLiteral("最近使用值文件无效：%1").arg(path_);
        if (error) *error = loadError_;
        return false;
    }
    protocols_ = document.object().value(QStringLiteral("protocols")).toObject();
    return true;
}

QJsonObject CommandValueStore::values(const QString &protocol, const CommandDefinition &command) const {
    const auto stored = protocols_.value(protocol).toObject().value(command.commandId).toObject();
    QJsonObject result;
    QSet<QString> ambiguousNames;
    QSet<QString> seenNames;
    for (const auto &field : command.fields) {
        if (field.inputMode == QStringLiteral("fixed")) continue;
        if (seenNames.contains(field.name)) ambiguousNames.insert(field.name);
        seenNames.insert(field.name);
    }
    for (const auto &field : command.fields) {
        if (field.inputMode == QStringLiteral("fixed") || ambiguousNames.contains(field.name)) continue;
        const auto entry = stored.value(field.name).toObject();
        // Each field restores independently, including incomplete raw editing text.
        if (entry.value(QStringLiteral("input_type")).toString() == resolvedInputDataType(field)
            && entry.value(QStringLiteral("data_type")).toString() == resolvedOutputDataType(field)
            && entry.contains(QStringLiteral("value")))
            result.insert(field.name, entry.value(QStringLiteral("value")));
    }
    return result;
}

bool CommandValueStore::put(const QString &protocol, const CommandDefinition &command,
                            const QJsonObject &raw, QString *error) {
    if (protocol.isEmpty() || path_.isEmpty()) return true;
    QJsonObject fields = protocols_.value(protocol).toObject().value(command.commandId).toObject();
    for (const auto &field : command.fields)
        if (field.inputMode != QStringLiteral("fixed") && raw.contains(field.name))
        fields.insert(field.name, QJsonObject{{"input_type", resolvedInputDataType(field)}, {"data_type", resolvedOutputDataType(field)}, {"value", raw.value(field.name)}});
    auto commands = protocols_.value(protocol).toObject(); commands.insert(command.commandId, fields);
    const auto previous = protocols_;
    protocols_.insert(protocol, commands);
    if (save(error)) return true;
    protocols_ = previous;
    return false;
}
bool CommandValueStore::clear(const QString &protocol, const QString &commandId, QString *error) {
    const auto previous = protocols_;
    auto commands = protocols_.value(protocol).toObject(); commands.remove(commandId);
    protocols_.insert(protocol, commands);
    if (save(error)) return true;
    protocols_ = previous;
    return false;
}
bool CommandValueStore::save(QString *error) {
    if (!loadError_.isEmpty()) { if (error) *error = loadError_; return false; }
    if (!QDir().mkpath(QFileInfo(path_).absolutePath())) { if (error) *error = QStringLiteral("无法创建最近使用值目录"); return false; }
    QSaveFile file(path_);
    const auto bytes = QJsonDocument(QJsonObject{{"schema_version", "1.0"}, {"protocols", protocols_}}).toJson();
    if (!file.open(QIODevice::WriteOnly) || file.write(bytes) != bytes.size() || !file.commit()) {
        if (error) *error = file.errorString(); return false;
    }
    return true;
}
} // namespace vtc
