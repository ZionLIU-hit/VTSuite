#pragma once
#include <QJsonArray>
#include <QJsonObject>
#include <QStringList>
#include <QSet>

namespace vtc {
struct CommandParameterRow { QString name; QString value; };

inline QString commandParameterValue(const QJsonValue& value) {
    if (value.isString()) return value.toString();
    if (value.isDouble()) return QString::number(value.toDouble(), 'g', 15);
    if (value.isBool()) return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    if (value.isArray()) { QStringList items; for (const auto& item : value.toArray()) items.append(commandParameterValue(item)); return items.join(", "); }
    if (value.isObject()) {
        const auto object = value.toObject();
        for (const auto& key : {"display_value", "label", "value"})
            if (object.contains(key)) return commandParameterValue(object.value(key));
        QStringList items; for (auto it = object.begin(); it != object.end(); ++it)
            items.append(it.key() + " = " + commandParameterValue(it.value()));
        return items.join(", ");
    }
    return {};
}

inline QList<CommandParameterRow> formatCommandParameterRows(const QJsonArray& fields,
        const QJsonObject& parameters = {}, const QJsonArray& recordedOrder = {}) {
    QList<CommandParameterRow> rows;
    QSet<QString> included;
    const auto add = [&](const QJsonObject& field, const QString& key) {
        if (included.contains(key)) return;
        const bool decoded = field.value("is_parameter").toBool();
        if (!parameters.contains(key) && !decoded) return;
        QString name = field.value("variable_name").toString(key);
        const int occurrence = field.value("occurrence").toInt();
        if (field.value("variable_name").toString().isEmpty() && occurrence > 0)
            name += QStringLiteral(" [%1]").arg(occurrence);
        const QJsonValue raw = parameters.contains(key) ? parameters.value(key)
            : field.value("business_value");
        QString value = decoded ? field.value("display_value").toString(commandParameterValue(raw))
                                : commandParameterValue(raw);
        QStringList labels;
        for (const auto& label : field.value("lookup_labels").toArray()) labels.append(label.toString());
        if (labels.isEmpty()) for (const auto& item : field.value("options").toArray(field.value("input_options").toArray())) {
            const auto option = item.toObject();
            if (commandParameterValue(option.value("value")) == commandParameterValue(raw)) {
                const QString label = option.value("label").toString(option.value("name").toString());
                if (!label.isEmpty()) labels.append(label);
            }
        }
        if (!labels.isEmpty()) value = labels.join(" / ") + " [" + commandParameterValue(raw) + "]";
        const QString unit = field.value("unit").toString();
        if (!unit.isEmpty() && !value.endsWith(unit)) value += " " + unit;
        rows.append({name, value}); included.insert(key);
    };
    // The captured encoder segments preserve the send-time field order.
    for (const auto& segment : recordedOrder) {
        const QString name = segment.toObject().value("name").toString();
        QJsonObject definition;
        for (const auto& field : fields) if (field.toObject().value("name").toString() == name) { definition = field.toObject(); break; }
        add(definition, name);
    }
    for (const auto& field : fields) add(field.toObject(), field.toObject().value("name").toString());
    for (auto it = parameters.begin(); it != parameters.end(); ++it) add({}, it.key());
    return rows;
}

inline QString formatCommandParameterClipboard(const QString& name, const QString& id,
                                               const QList<CommandParameterRow>& rows) {
    QStringList lines{name.isEmpty() || name == id ? id : name + " / " + id, QString{}};
    for (const auto& row : rows) lines.append(row.name + " = " + row.value);
    return lines.join('\n');
}
}
