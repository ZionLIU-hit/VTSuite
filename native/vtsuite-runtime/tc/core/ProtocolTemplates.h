#pragma once

// JSON 1.2 is a storage codec. Existing runtime calls, XML, and references from
// test sequences still use the original command IDs and expanded definitions.
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSet>

namespace vtc::protocol_templates {

constexpr int sceneFields = 38;
constexpr int sceneBytes = 276;
constexpr int maxSlots = 65535 / sceneBytes;

inline QJsonObject takeKeys(QJsonObject &source, std::initializer_list<const char *> keys) {
    QJsonObject result;
    for (auto key : keys)
        if (source.contains(key)) result.insert(key, source.take(key));
    return result;
}

inline bool merge(QJsonObject &dest, const QJsonObject &from, std::initializer_list<const char *> allowed) {
    auto filtered = from;
    const auto patch = takeKeys(filtered, allowed);
    if (!filtered.isEmpty()) return false;
    for (auto it = patch.begin(); it != patch.end(); ++it) {
        if (dest.contains(it.key())) return false;
        dest.insert(it.key(), it.value());
    }
    return true;
}

// Values are matched by position, never by a translated field name. Keep
// source values as JSON strings or numbers without reformatting either.
inline QJsonObject splitField(QJsonObject &field) {
    if (field.value("input_mode") == "fixed") return {};
    auto values = takeKeys(field, {"default_value", "output_value"});
    auto meta = field.value("metadata").toObject();
    if (meta.contains("xlsx_initial_value")) {
        values["xlsx_initial_value"] = meta.take("xlsx_initial_value");
        field["metadata"] = meta;
    }
    return values;
}

inline bool applyField(QJsonObject &field, QJsonObject values) {
    if (values.isEmpty()) return true;
    if (field.value("input_mode") == "fixed") return false;
    if (values.contains("xlsx_initial_value")) {
        auto meta = field.value("metadata").toObject();
        if (meta.contains("xlsx_initial_value")) return false;
        meta["xlsx_initial_value"] = values.take("xlsx_initial_value");
        field["metadata"] = meta;
    }
    return merge(field, values, {"default_value", "output_value"});
}

inline QJsonObject reserve(int offset, int size) {
    return {{"bit_items", QJsonArray{}}, {"byte_order", "big"}, {"description", ""},
            {"enum", QJsonObject{}}, {"enum_entries", QJsonArray{}},
            {"fixed_value", QString(size * 2, '0')}, {"input_mode", "fixed"},
            {"input_options", QJsonArray{}}, {"input_type", QStringLiteral("原码")},
            {"memory_role", "none"}, {"name", QStringLiteral("保留字节 %1–%2").arg(offset).arg(offset + size - 1)},
            {"output_type", QStringLiteral("值")}, {"remark", ""}, {"required", true}, {"type", "raw"}, {"unit", ""}};
}

inline bool sceneBinding(const QJsonObject &binding) {
    return binding.value("node") == "VXWORK" && binding.value("function_id").toInt() == 221
        && binding.value("interface_id").toInt() == 91 && binding.value("split_994").toBool();
}

inline QString suffix(int offset) { return QStringLiteral("（字节 %1）").arg(offset); }

struct Scene {
    QJsonArray layout;
    QJsonArray sequence; // null = original zero-filled reserved slot
    QJsonArray profile;  // quaternion and angular-rate coordinate selectors
};

// Only fold an exact, reversible scene layout. An edited or unfamiliar field,
// offset, reserve, or encoding must survive as its own regular definition.
inline bool splitScene(const QJsonObject &command, const QJsonArray &fields,
                       const QJsonArray &values, Scene &scene) {
    const auto meta = command.value("metadata").toObject();
    const auto binding = meta.value("sunwise_control").toObject();
    const int count = binding.value("unit_id").toInt();
    const bool customScene = command.value("packet_format") == "custom" && meta.value("scene_template").toBool()
        && !command.value("format").toObject().value("fixed_length").toBool();
    if ((!customScene && command.value("packet_format") != "sunwise_control") || meta.contains("sunwise_payload_size")
        || !command.value("enabled").toBool(true) || command.value("binary_passthrough").toBool()
        || command.value("generator_type") != "normal" || command.value("target_type") != "standard"
        || !sceneBinding(binding) || count < 1 || count > maxSlots) return false;
    int at = 0, offset = 0;
    bool previousReserve = false;
    while (at < fields.size()) {
        const auto first = fields.at(at).toObject();
        if (first.value("input_mode") == "fixed") {
            const int bytes = first.value("fixed_value").toString().size() / 2;
            if (previousReserve || !bytes || bytes % sceneBytes || offset + bytes > sceneBytes * count
                || first != reserve(offset, bytes)) return false;
            for (int s = 0; s < bytes / sceneBytes; ++s) scene.sequence.append(QJsonValue::Null);
            offset += bytes;
            previousReserve = true;
            ++at;
            continue;
        }
        previousReserve = false;
        if (at + sceneFields > fields.size() || offset + sceneBytes > sceneBytes * count) return false;
        QJsonArray layout, profile, data;
        for (int j = 0; j < sceneFields; ++j, ++at) {
            auto field = fields.at(at).toObject();
            const QString type = j < 7 ? QStringLiteral("sint32") : QStringLiteral("float64");
            if (field.value("input_mode") != "parameter" || field.value("byte_order") != "little"
                || field.value("input_type") != type || field.value("output_type") != type + "Inv"
                || field.value("metadata").toObject().contains("sunwise_byte_offset")) return false;
            auto name = field.value("name").toString();
            if (!scene.layout.isEmpty()) {
                const auto ending = suffix(offset);
                if (!name.endsWith(ending)) return false;
                name.chop(ending.size());
                field["name"] = name;
            }
            if (name.isEmpty() || (j == 0 && name != QStringLiteral("场景编号"))
                || (j == 2 && name != QStringLiteral("注入四元数坐标系选择"))
                || (j == 3 && name != QStringLiteral("注入角速度坐标系选择"))) return false;
            const auto defaults = values.at(at).toObject();
            bool initialized = false;
            for (const auto &value : defaults)
                if (!value.isNull() && !value.isUndefined()) initialized = true;
            if (!initialized) return false;
            if (j == 2 || j == 3) profile.append(takeKeys(field, {"enum", "enum_entries", "input_options"}));
            layout.append(field);
            data.append(values.at(at));
            offset += j < 7 ? 4 : 8;
        }
        if (scene.layout.isEmpty()) {
            scene.layout = layout;
            scene.profile = profile;
        } else if (scene.layout != layout || scene.profile != profile) return false;
        scene.sequence.append(data);
    }
    return !scene.layout.isEmpty() && scene.sequence.size() == count;
}

inline QJsonArray splitValues(QJsonObject &command) {
    QJsonArray values, fields;
    for (const auto &value : command.value("parameters").toArray()) {
        auto field = value.toObject();
        values.append(splitField(field));
        fields.append(field);
    }
    command["parameters"] = fields;
    return values;
}

inline bool identifyScene(QJsonObject command, Scene &scene) {
    scene = Scene{};
    const auto values = splitValues(command);
    return splitScene(command, command.value("parameters").toArray(), values, scene);
}

// The only interchangeable selector layout adds an initial "no update"
// choice. Keep full profiles for encoding and isolate unrelated enum edits.
inline QJsonArray sharedProfile(QJsonArray profile) {
    const auto optional = [](const QJsonValue &value) {
        const auto item = value.toObject();
        return item.value("label") == QStringLiteral("不更新")
            && item.value("value").toVariant().toString() == "0";
    };
    for (int i = 0; i < profile.size(); ++i) {
        auto selector = profile.at(i).toObject();
        auto choices = selector.value("input_options").toArray();
        if (choices.size() != 3 || !optional(choices.first())) continue;
        choices.removeFirst();
        selector["input_options"] = choices;
        auto entries = selector.value("enum_entries").toArray();
        if (!entries.isEmpty() && optional(entries.first())) {
            entries.removeFirst();
            selector["enum_entries"] = entries;
        }
        auto mapping = selector.value("enum").toObject();
        if (mapping.value(QStringLiteral("不更新")).toVariant().toString() == "0") {
            mapping.remove(QStringLiteral("不更新"));
            selector["enum"] = mapping;
        }
        profile[i] = selector;
    }
    return profile;
}

inline QString intern(QJsonObject &table, QHash<QByteArray, QString> &index,
                      const QJsonObject &row, const QString &prefix, const QJsonArray &profile = {}) {
    const auto key = QJsonDocument(QJsonArray{row, sharedProfile(profile)}).toJson(QJsonDocument::Compact);
    auto found = index.constFind(key);
    if (found != index.constEnd()) return found.value();
    const auto id = prefix + QString::number(table.size() + 1).rightJustified(2, '0');
    table[id] = row;
    index.insert(key, id);
    return id;
}

inline QJsonObject pack(const QJsonArray &definitions) {
    QJsonObject templates, snapshots;
    QJsonArray instances;
    QHash<QByteArray, QString> templateIds, snapshotIds;
    for (const auto &entry : definitions) {
        auto command = entry.toObject();
        auto record = takeKeys(command, {"command_id", "name", "category", "description"});
        auto meta = command.value("metadata").toObject();
        const bool control = meta.value("sunwise_control").isObject();
        const auto instanceMeta = takeKeys(meta, {"sunwise_source", "sunwise_aliases", "default_interface_id"});
        if (!instanceMeta.isEmpty()) record["metadata"] = instanceMeta;
        QJsonArray values;
        if (control) values = splitValues(command);
        auto fields = command.value("parameters").toArray();
        if (!control)
            for (qsizetype i = 0; i < fields.size(); ++i) values.append(QJsonObject{});
        Scene scene;
        const bool composite = control && splitScene(command, fields, values, scene);
        if (composite) {
            auto binding = meta.value("sunwise_control").toObject();
            binding.remove("unit_id"); // slot count, including reservations
            meta["sunwise_control"] = binding;
            fields = scene.layout;
        }
        if (command.contains("metadata")) command["metadata"] = meta;
        command["parameters"] = fields;
        QJsonObject shape{{"definition", command}, {"kind", composite ? "scene" : "command"}};
        if (composite) shape["slot_bytes"] = sceneBytes;
        const auto id = intern(templates, templateIds, shape, "T", composite ? scene.profile : QJsonArray{});
        record["template_id"] = id;
        if (composite) {
            auto saved = templates.value(id).toObject();
            auto profiles = saved.value("enum_profiles").toArray();
            int profileId = 0;
            while (profileId < profiles.size() && profiles.at(profileId) != scene.profile) ++profileId;
            if (profileId == profiles.size()) profiles.append(scene.profile);
            saved["enum_profiles"] = profiles;
            templates[id] = saved;
            QJsonArray sequence;
            for (const auto &slot : scene.sequence) {
                if (slot.isNull()) sequence.append(QJsonValue::Null);
                else sequence.append(intern(snapshots, snapshotIds,
                    {{"template_id", id}, {"enum_profile", profileId},
                     {"values", slot}}, "S"));
            }
            record["scene_slots"] = sequence;
        } else record["values"] = values;
        instances.append(record);
    }
    return {{"schema_version", "1.2"}, {"templates", templates}, {"instances", instances},
            {"scene_snapshots", snapshots}};
}

inline bool expandScene(const QJsonObject &shape, const QJsonObject &record,
                        const QJsonObject &snapshots, QSet<QString> &used,
                        QJsonObject &command, qint64 &budget) {
    const auto layout = command.value("parameters").toArray();
    const auto sequence = record.value("scene_slots").toArray();
    const auto profiles = shape.value("enum_profiles").toArray();
    auto meta = command.value("metadata").toObject();
    auto binding = meta.value("sunwise_control").toObject();
    if (shape.value("slot_bytes").toInt() != sceneBytes || layout.size() != sceneFields
        || sequence.isEmpty() || sequence.size() > maxSlots || record.contains("values")
        || binding.contains("unit_id") || !sceneBinding(binding)) return false;
    binding["unit_id"] = int(sequence.size());
    meta["sunwise_control"] = binding;
    command["metadata"] = meta;
    QJsonArray fields;
    bool first = true;
    int previousProfile = -1;
    const auto layoutSize = QJsonDocument(layout).toJson(QJsonDocument::Compact).size();
    for (int pos = 0; pos < sequence.size();) {
        const auto slot = sequence.at(pos);
        int offset = pos * sceneBytes;
        if (slot.isNull()) {
            const int start = pos++;
            while (pos < sequence.size() && sequence.at(pos).isNull()) ++pos;
            const int bytes = (pos - start) * sceneBytes;
            if ((budget -= bytes * 2) < 0) return false;
            fields.append(reserve(offset, bytes));
            continue;
        }
        if (!slot.isString() || slot.toString().isEmpty()) return false;
        const auto block = snapshots.value(slot.toString()).toObject();
        const auto values = block.value("values").toArray();
        const int profile = block.value("enum_profile").toInt(-1);
        if (block.value("template_id") != record.value("template_id") || values.size() != sceneFields
            || profile < 0 || profile >= profiles.size() || (!first && profile != previousProfile)) return false;
        const auto enums = profiles.at(profile).toArray();
        if (enums.size() != 2 || (first && profile && sharedProfile(enums) != sharedProfile(profiles.first().toArray()))) return false;
        budget -= layoutSize + QJsonDocument(values).toJson(QJsonDocument::Compact).size()
            + QJsonDocument(enums).toJson(QJsonDocument::Compact).size();
        if (budget < 0) return false;
        used.insert(slot.toString());
        for (int j = 0; j < sceneFields; ++j) {
            auto field = layout.at(j).toObject();
            if ((j == 2 || j == 3) && (!enums.at(j - 2).isObject()
                || !merge(field, enums.at(j - 2).toObject(), {"enum", "enum_entries", "input_options"}))) return false;
            if (!values.at(j).isObject() || !applyField(field, values.at(j).toObject())) return false;
            if (!first) field["name"] = field.value("name").toString() + suffix(offset);
            fields.append(field);
            offset += j < 7 ? 4 : 8;
        }
        previousProfile = profile;
        first = false;
        ++pos;
    }
    command["parameters"] = fields;
    Scene check;
    return !first && identifyScene(command, check);
}

inline bool unpack(const QJsonObject &root, QJsonArray &definitions, QString *error) {
    auto fail = [&](const QString &message) {
        if (error) *error = message;
        return false;
    };
    if (root.value("schema_version") != "1.2" || !root.value("instances").isArray()
        || !root.value("templates").isObject() || !root.value("scene_snapshots").isObject()
        || root.contains("commands")) return fail(QStringLiteral("模板协议库版本或结构无效。"));
    const auto templates = root.value("templates").toObject();
    const auto snapshots = root.value("scene_snapshots").toObject();
    QSet<QString> usedTemplates, usedSnapshots;
    // A short JSON file can reference a large structure repeatedly. Bound the
    // expanded document, including repeated slots, before materializing it.
    qint64 budget = 64LL * 1024 * 1024;
    QJsonArray result;
    for (const auto &instance : root.value("instances").toArray()) {
        auto record = instance.toObject();
        const auto id = record.value("template_id").toString();
        const auto shape = templates.value(id).toObject();
        auto command = shape.value("definition").toObject();
        const auto code = record.value("command_id").toString();
        const auto invalid = [&]() {
            return fail(QStringLiteral("指令实例 %1（第 %2 项）的模板、参数或场景引用无效。")
                        .arg(code).arg(result.size() + 1));
        };
        if (code.trimmed().isEmpty() || id.isEmpty() || !record.value("name").isString()
            || !command.value("parameters").isArray()) return invalid();
        usedTemplates.insert(id);
        budget -= QJsonDocument(command).toJson(QJsonDocument::Compact).size()
            + QJsonDocument(record).toJson(QJsonDocument::Compact).size();
        if (budget < 0) return fail(QStringLiteral("协议库展开后超过容量，请按库拆分。"));
        if (shape.value("kind") == "scene") {
            if (!expandScene(shape, record, snapshots, usedSnapshots, command, budget)) return invalid();
            record.remove("scene_slots");
        } else {
            if (shape.value("kind") != "command" || !record.value("values").isArray()) return invalid();
            const auto values = record.take("values").toArray();
            auto fields = command.value("parameters").toArray();
            if (fields.size() != values.size()) return invalid();
            for (int i = 0; i < fields.size(); ++i) {
                if (!fields.at(i).isObject() || !values.at(i).isObject()) return invalid();
                if (values.at(i).toObject().isEmpty()) continue;
                auto field = fields.at(i).toObject();
                if (!applyField(field, values.at(i).toObject())) return invalid();
                fields[i] = field;
            }
            command["parameters"] = fields;
        }
        if (record.contains("metadata")) {
            auto meta = command.value("metadata").toObject();
            if (!record.value("metadata").isObject() || !merge(meta, record.take("metadata").toObject(),
                {"sunwise_source", "sunwise_aliases", "default_interface_id"})) return invalid();
            command["metadata"] = meta;
        }
        record.remove("template_id");
        if (!merge(command, record, {"command_id", "name", "category", "description"})) return invalid();
        result.append(command);
    }
    if (usedTemplates.size() != templates.size() || usedSnapshots.size() != snapshots.size())
        return fail(QStringLiteral("库中含未关联的模板或场景快照，无法无损展开。"));
    definitions = result;
    return true;
}

inline bool write(const QJsonArray &definitions, QJsonObject *root, QString *error) {
    bool control = false;
    for (const auto &entry : definitions) {
        if (entry.toObject().value("metadata").toObject().value("sunwise_control").isObject()) {
            control = true;
            break;
        }
    }
    if (!control) {
        *root = {{"schema_version", "1.1"}, {"commands", definitions}};
        return true;
    }
    auto compact = pack(definitions);
    QJsonArray restored;
    if (!unpack(compact, restored, error)) return false;
    if (restored != definitions) {
        if (error) *error = QStringLiteral("保存前验证失败，协议模板无法还原全部实例。");
        return false;
    }
    *root = compact;
    return true;
}

} // namespace vtc::protocol_templates
