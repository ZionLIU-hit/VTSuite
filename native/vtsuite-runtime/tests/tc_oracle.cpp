#include "core/CommandCore.h"
#include "core/ProtocolService.h"
#include "core/CommandDecoder.h"
#include <QCoreApplication>
#include <QFile>
#include <QJsonDocument>
#include <iostream>
int main(int argc, char** argv) {
  QCoreApplication app(argc, argv);
  if (app.arguments().size() != 2) return 2;
  QFile input(app.arguments().at(1)); if (!input.open(QIODevice::ReadOnly)) return 3;
  const auto request = QJsonDocument::fromJson(input.readAll()).object();
  vtc::ProtocolService parser; QList<vtc::CommandDefinition> commands; QStringList warnings; QString error;
  if (!parser.parse(request, &commands, &warnings, &error)) { std::cout << QJsonDocument(QJsonObject{{"error", error}}).toJson(QJsonDocument::Compact).toStdString(); return 4; }
  QJsonArray results;
  for (const auto& command : commands) {
    auto values = request.value("parametersByCommand").toObject().value(command.commandId).toObject();
    if (values.isEmpty()) for (const auto& field : command.fields) {
      auto value = vtc::resolvedInputValue(field);
      if (value.isUndefined() || value.isNull()) value = field.inputOptions.isEmpty() ? QJsonValue(0) : field.inputOptions.first().toObject().value("value");
      values[field.name] = value;
    }
    auto preview = vtc::CommandEncoder().preview(command, values, {});
    QJsonObject row{{"definition", vtc::CommandCatalog::toJson(command)}, {"preview", preview.toJson()}};
    if (preview.ok) row["decoded"] = vtc::CommandDecoder().decode(preview.encoded, QList<vtc::CommandDefinition>{command}).toJson();
    results.append(row);
  }
  std::cout << QJsonDocument(QJsonObject{{"commands", results}, {"warnings", QJsonArray::fromStringList(warnings)}}).toJson(QJsonDocument::Compact).toStdString();
}
