#pragma once

#include "RuntimeError.h"
#include "core/CommandCore.h"
#include "core/ProtocolTemplates.h"

namespace vtsuite {

// A source packet only carries its business fields. The selected communication
// interface owns outer framing, including any fragmentation and checksums.
inline vtc::CommandDefinition controlPacketTemplate(const QJsonObject& request) {
  vtc::CommandDefinition command;
  command.commandId = "TC_001";
  command.name = QStringLiteral("主控源包");
  command.packetFormat = "sunwise_control";
  command.riskLevel = 4;
  command.packetId = QByteArray(2, 0);
  command.packetControl = QByteArray(2, 0);
  command.includeHeader = false;
  command.checksumBytes = 4;
  const auto layout = request.value("controlLayout").toString("custom");
  if (request.value("packetFormat").toString(request.value("packet_format").toString()) == "custom") {
    command.packetFormat = "custom";
    command.checksumBytes = 0;
    command.name = QStringLiteral("自定义协议");
    command.commandTemplateId = "custom";
    command.commandTemplateName = command.name;
    require(!request.contains("sunwiseControl"), "INVALID_ARGUMENT", "请在指令中设置默认封装参数。");
    if (layout == "custom") return command;
    command.metadata["scene_template"] = true;
  }
  if (layout == "custom") {
    const auto input = request.value("sunwiseControl").toObject();
    QJsonObject binding;
    for (auto key : {"node", "function_id", "interface_id", "unit_id", "split_994"})
      if (input.contains(key)) binding[key] = input.value(key);
    command.metadata["sunwise_control"] = binding;
    vtc::FieldDefinition field;
    field.name = QStringLiteral("参数1");
    field.inputType = field.outputType = "uint08";
    command.fields.append(field);
    // Validate with exactly the same node, width and integer rules as load/save.
    vtc::CommandDefinition checked;
    QString error;
    require(vtc::CommandCatalog::fromJson(vtc::CommandCatalog::toJson(command), &checked, &error),
            "INVALID_CONTROL_BINDING", error);
    return checked;
  }
  require(layout == "scene" || layout == "scene_optional", "INVALID_ARGUMENT", "主控源包结构无效。");
  require(!request.contains("sunwiseControl"), "INVALID_CONTROL_BINDING", "场景模板的初始绑定由协议结构确定。");
  command.name = QStringLiteral("动力学场景");
  command.metadata["sunwise_control"] = QJsonObject{
      {"node", "VXWORK"}, {"function_id", 221}, {"interface_id", 91}, {"unit_id", 1}, {"split_994", true}};

  // Only the schema and neutral editing defaults are built in. No operational
  // scene values, endpoints, source paths or IDs are copied from a catalog.
  auto add = [&](const QString& name, const QString& unit = QStringLiteral("无"),
                 std::initializer_list<std::pair<QString, int>> options = {}) {
    vtc::FieldDefinition field;
    field.name = name;
    field.unit = unit;
    field.inputType = field.type = command.fields.size() < 7 ? "sint32" : "float64";
    field.outputType = field.inputType + "Inv";
    field.byteOrder = "little";
    for (const auto& [label, value] : options) {
      field.inputOptions.append(QJsonObject{{"label", label}, {"value", value}});
      field.enumValues[label] = value;
    }
    field.metadata["xlsx_initial_value"] = QString::number(options.size() ? options.begin()->second : 0);
    command.fields.append(field);
  };
  add("场景编号");
  command.fields.last().remark = QStringLiteral("从1开始");
  command.fields.last().metadata["xlsx_initial_value"] = "1";
  add("注入轨道坐标系选择", "无", {{"地球J2000", 1}, {"月球J2000", 2}, {"月固系", 4}});
  for (auto name : {"注入四元数坐标系选择", "注入角速度坐标系选择"}) {
    if (layout == "scene_optional") add(name, "无", {{"不更新", 0}, {"J2000", 1}, {"月球天东北", 2}});
    else add(name, "无", {{"J2000", 1}, {"月球天东北", 2}});
  }
  add("着陆状态选择", "无", {{"未着陆", 0}, {"直接月面模式", 4}});
  add("器箭分离状态", "无", {{"未分离", 0}, {"已分离", 1}});
  add("两舱分离状态", "无", {{"未分离", 0}, {"已分离", 1}});
  add("绝对星时", "秒");
  command.fields.last().remark = QStringLiteral("0表示无效");
  auto addState = [&](const QString& vehicle) {
    for (auto axis : {"x", "y", "z"}) add(vehicle + "位置" + axis, "Km");
    for (auto axis : {"x", "y", "z"}) add(vehicle + "速度V" + axis, "Km/s");
  };
  addState("着陆器");
  for (int i = 1; i <= 4; ++i) add(QStringLiteral("着陆器四元数q") + QString::number(i));
  for (auto axis : {"x", "y", "z"}) add(QStringLiteral("着陆器角速度w") + axis, "度/秒");
  for (auto stage : {"登推", "推推"})
    for (auto tank : {"氧1", "氧2", "燃1", "燃2"})
      add(QString::fromUtf8(stage) + "燃料质量" + tank, "Kg");
  addState("飞船");
  for (auto angle : {"滚动角", "俯仰角", "偏航角"}) add(QStringLiteral("飞船轨道系姿态") + angle);
  vtc::protocol_templates::Scene scene;
  require(vtc::protocol_templates::identifyScene(vtc::CommandCatalog::toJson(command), scene),
          "INVALID_SCENE_TEMPLATE", "动力学场景模板结构异常。");
  return command;
}

} // namespace vtsuite
