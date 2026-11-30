#include "protocol/ProtocolIssueQuery.h"
#include "ResourceScope.h"
#include "TmService.h"

#include <QFile>
#include <QHash>
#include <QJsonDocument>
#include <QSaveFile>
#include <QSet>
#include <QStringList>
#include <QTemporaryDir>
#include <QtTest>

using namespace vtsuite;

class ProtocolIssueQueryTest final : public QObject
{
    Q_OBJECT

private slots:
    void xmlImportRetainsLateDiagnosticLocation()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString sourcePath = directory.filePath(QStringLiteral("diagnostics.xml"));
        QStringList xml{
            QStringLiteral("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"),
            QStringLiteral("<TelemetryProtocol schemaVersion=\"1.0\" protocolId=\"TM-DIAG-XML\" protocolName=\"导入诊断分页验收\" defaultEndianness=\"BigEndian\" defaultBitNumbering=\"MSB0\">"),
            QStringLiteral("  <TelemetryDefinitions>")
        };
        for (int row = 0; row < 204; ++row) {
            QString id = QStringLiteral("TM%1").arg(row + 1);
            if (row == 202) id = QStringLiteral("TM1");
            const QString subsystem = row == 0 ? QStringLiteral("传感器 A")
                : row == 9 ? QStringLiteral("传感器 B") : QStringLiteral("传感器");
            xml.append(QStringLiteral("    <Telemetry id=\"%1\" name=\"遥测 TM%2\" dataType=\"UInt8\" unit=\"raw\" subsystem=\"%3\">")
                           .arg(id).arg(row + 1).arg(subsystem));
            xml.append(QStringLiteral("      <SourceField streamPosition=\"%1\" declaredLength=\"1\" streamBit=\"7\" bitWidth=\"0\" endianness=\"BigEndian\" bitNumbering=\"MSB0\" />")
                           .arg(row));
            xml.append(QStringLiteral("      <Conversion scale=\"1\" bias=\"0\" />"));
            if (row >= 202)
                xml.append(QStringLiteral("      <Description>已填写说明</Description>"));
            xml.append(QStringLiteral("    </Telemetry>"));
        }
        xml.append(QStringLiteral("  </TelemetryDefinitions>"));
        xml.append(QStringLiteral("</TelemetryProtocol>"));
        QSaveFile source(sourcePath);
        QVERIFY(source.open(QIODevice::WriteOnly));
        const QByteArray sourceBytes = xml.join(QLatin1Char('\n')).toUtf8();
        QCOMPARE(source.write(sourceBytes), qint64(sourceBytes.size()));
        QVERIFY(source.commit());

        TmService service(directory.filePath(QStringLiteral("runtime")));
        const QJsonObject scope{
            {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
            {QStringLiteral("rootPath"), directory.path()},
            {QStringLiteral("sources"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("protocols")},
                {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
                {QStringLiteral("type"), QStringLiteral("directory")},
                {QStringLiteral("absolutePath"), directory.path()},
                {QStringLiteral("resourceKind"), QStringLiteral("tm_protocol")}
            }}}
        };
        QJsonObject parameters{
            {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("resourceId"), ResourceScope::id(
                QStringLiteral("protocols"), QStringLiteral("diagnostics.xml"))},
            {QStringLiteral("issueSeverity"), QStringLiteral("error")},
            {QStringLiteral("issueLimit"), 50}
        };
        const QJsonObject imported = service.call(QStringLiteral("tm.protocol.import"), parameters);
        QCOMPARE(imported.value(QStringLiteral("errorTotal")).toInt(), 1);
        QCOMPARE(imported.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(imported.value(QStringLiteral("issueTotal")).toInt(), 203);
        QCOMPARE(imported.value(QStringLiteral("matchedIssueTotal")).toInt(), 1);
        const QJsonObject duplicate = imported.value(QStringLiteral("issues"))
                                         .toArray().first().toObject();
        QCOMPARE(duplicate.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM1"));
        QCOMPARE(duplicate.value(QStringLiteral("table_index")).toInt(), 0);
        QCOMPARE(duplicate.value(QStringLiteral("row_index")).toInt(), 202);
        QVERIFY(duplicate.value(QStringLiteral("line")).toInt() > 0);
        QVERIFY(duplicate.value(QStringLiteral("column")).toInt() > 0);
        QCOMPARE(duplicate.value(QStringLiteral("sourceRowIndex")).toInt(), 202);
    }

    void filtersCompleteIssueSetBeforePaging()
    {
        QJsonArray issues;
        for (int row = 0; row < 202; ++row) {
            issues.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("warning")},
                {QStringLiteral("code"), QStringLiteral("LAYOUT_WARNING")},
                {QStringLiteral("message"), QStringLiteral("字段使用了非连续位置。")},
                {QStringLiteral("source_table_index"), 2},
                {QStringLiteral("source_row_index"), row},
                {QStringLiteral("telemetry_id"), QStringLiteral("TM%1").arg(row)},
                {QStringLiteral("field"), QStringLiteral("positions")}
            });
        }
        issues.append(QJsonObject{
            {QStringLiteral("severity"), QStringLiteral("error")},
            {QStringLiteral("code"), QStringLiteral("LATE_ERROR")},
            {QStringLiteral("message"), QStringLiteral("真实错误位于警告之后。")},
            {QStringLiteral("table_index"), 4},
            {QStringLiteral("row_index"), 7},
            {QStringLiteral("telemetryId"), QStringLiteral("TM10")},
            {QStringLiteral("field_name"), QStringLiteral("declaredLength")}
        });

        QCOMPARE(filterProtocolIssues(issues, QStringLiteral("all"), {}).size(), 203);
        const auto warnings = filterProtocolIssues(
            issues, QStringLiteral("warning"), QStringLiteral("非连续位置"));
        QCOMPARE(warnings.size(), 202);
        QJsonObject warningPage{{QStringLiteral("issueSeverity"), QStringLiteral("warning")},
                                {QStringLiteral("issueQuery"), QStringLiteral("非连续位置")}};
        pageProtocolIssues(warnings, 150, 50, &warningPage);
        QCOMPARE(warningPage.value(QStringLiteral("matchedIssueTotal")).toInt(), 202);
        QCOMPARE(warningPage.value(QStringLiteral("issues")).toArray().size(), 50);
        QCOMPARE(warningPage.value(QStringLiteral("issueOffset")).toInt(), 150);
        QCOMPARE(warningPage.value(QStringLiteral("nextIssueOffset")).toInt(), 200);
        const auto& row = warningPage.value(QStringLiteral("issues")).toArray().first().toObject();
        QCOMPARE(row.value(QStringLiteral("table_index")).toInt(), 2);
        QCOMPARE(row.value(QStringLiteral("row_index")).toInt(), 150);
        QCOMPARE(row.value(QStringLiteral("sourceTableIndex")).toInt(), 2);
        QCOMPARE(row.value(QStringLiteral("sourceRowIndex")).toInt(), 150);

        const auto errors = filterProtocolIssues(
            issues, QStringLiteral("error"), QStringLiteral("tm10"));
        QCOMPARE(errors.size(), 1);
        QJsonObject errorPage{{QStringLiteral("issueSeverity"), QStringLiteral("error")} };
        pageProtocolIssues(errors, 0, 50, &errorPage);
        const auto error = errorPage.value(QStringLiteral("issues")).toArray().first().toObject();
        QCOMPARE(error.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM10"));
        QCOMPARE(error.value(QStringLiteral("table_index")).toInt(), 4);
        QCOMPARE(error.value(QStringLiteral("row_index")).toInt(), 7);
        QCOMPARE(error.value(QStringLiteral("source_table_index")).toInt(), 4);
        QCOMPARE(error.value(QStringLiteral("source_row_index")).toInt(), 7);
        QCOMPARE(errorPage.value(QStringLiteral("nextIssueOffset")).type(), QJsonValue::Type::Null);

        const auto nameSearch = filterProtocolIssues(
            issues, QStringLiteral("all"), QStringLiteral("LATE_ERROR"));
        QCOMPARE(nameSearch.size(), 1);
    }

    void oneOversizeIssueStillHonorsResponseByteLimit()
    {
        const QJsonArray issues{QJsonObject{
            {QStringLiteral("severity"), QStringLiteral("error")},
            {QStringLiteral("message"), QString(300 * 1024, QChar(u'长'))}
        }};
        const auto filtered = filterProtocolIssues(issues, QStringLiteral("all"), {});
        QJsonObject result;
        QVERIFY_EXCEPTION_THROWN(pageProtocolIssues(filtered, 0, 10, &result),
                                 RuntimeError);
    }

    void longChineseIssuesAdvanceByActualPageLength()
    {
        QJsonArray issues;
        for (int index = 0; index < 120; ++index) {
            issues.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("warning")},
                {QStringLiteral("code"), QStringLiteral("LONG_TEXT")},
                {QStringLiteral("message"), QString(1000, QChar(u'警'))},
                {QStringLiteral("row_index"), index}
            });
        }
        const auto filtered = filterProtocolIssues(
            issues, QStringLiteral("warning"), QStringLiteral("警"));
        QJsonObject firstResult;
        pageProtocolIssues(filtered, 0, 500, &firstResult);
        const auto firstPage = firstResult.value(QStringLiteral("issues")).toArray();
        QVERIFY(!firstPage.isEmpty());
        QVERIFY(firstPage.size() < 120);
        QVERIFY(QJsonDocument(firstPage).toJson(QJsonDocument::Compact).size()
                <= 250 * 1024);
        QCOMPARE(firstResult.value(QStringLiteral("nextIssueOffset")).toInt(),
                 firstPage.size());

        QJsonObject secondResult;
        pageProtocolIssues(filtered, firstResult.value(QStringLiteral("nextIssueOffset")).toInt(),
                           500, &secondResult);
        const auto secondPage = secondResult.value(QStringLiteral("issues")).toArray();
        QCOMPARE(firstPage.size() + secondPage.size(), 120);
        QVERIFY(secondResult.value(QStringLiteral("nextIssueOffset")).isNull());
        QCOMPARE(secondPage.last().toObject().value(QStringLiteral("row_index")).toInt(), 119);
    }

    void importValidationFiltersAllIssuesAndStillBlocksErrors()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString sourcePath = directory.filePath(QStringLiteral("diagnostics.json"));

        QJsonArray telemetry;
        for (int row = 0; row < 204; ++row) {
            const QString id = QStringLiteral("TM%1").arg(row + 1);
            telemetry.append(QJsonObject{
                {QStringLiteral("id"), id},
                {QStringLiteral("name"), QStringLiteral("遥测 %1").arg(id)},
                {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                {QStringLiteral("streamPosition"), row},
                {QStringLiteral("declaredLength"), 1},
                {QStringLiteral("endianness"), QStringLiteral("BigEndian")},
                {QStringLiteral("bitNumbering"), QStringLiteral("MSB0")},
                {QStringLiteral("subsystem"), row == 0 || row == 9
                    ? QStringLiteral("已分类") : QString()}
            });
        }
        const QJsonObject sourceProtocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), QStringLiteral("diagnostics")},
            {QStringLiteral("protocolName"), QStringLiteral("诊断分页验收")},
            {QStringLiteral("defaultEndianness"), QStringLiteral("BigEndian")},
            {QStringLiteral("defaultBitNumbering"), QStringLiteral("MSB0")},
            {QStringLiteral("telemetry"), telemetry}
        };
        QSaveFile source(sourcePath);
        QVERIFY(source.open(QIODevice::WriteOnly));
        const QByteArray sourceBytes = QJsonDocument(sourceProtocol).toJson();
        QCOMPARE(source.write(sourceBytes), qint64(sourceBytes.size()));
        QVERIFY(source.commit());

        TmService service(directory.filePath(QStringLiteral("runtime")));
        const QJsonObject scope{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("rootPath"), directory.path()},
            {QStringLiteral("sources"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("protocols")},
                {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
                {QStringLiteral("type"), QStringLiteral("directory")},
                {QStringLiteral("absolutePath"), directory.path()},
                {QStringLiteral("resourceKind"), QStringLiteral("tm_protocol")}
            }}}
        };
        QJsonObject parameters{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("resourceId"), ResourceScope::id(
                QStringLiteral("protocols"), QStringLiteral("diagnostics.json"))}
        };
        const QJsonObject imported = service.call(QStringLiteral("tm.protocol.import"), parameters);
        QCOMPARE(imported.value(QStringLiteral("total")).toInt(), 204);
        const QString draftId = imported.value(QStringLiteral("draftId")).toString();
        QVERIFY(!draftId.isEmpty());

        QJsonArray editedTelemetry = telemetry;
        auto tm10Duplicate = editedTelemetry.at(201).toObject();
        tm10Duplicate.insert(QStringLiteral("id"), QStringLiteral("TM10"));
        tm10Duplicate.insert(QStringLiteral("sourceTableIndex"), 0);
        tm10Duplicate.insert(QStringLiteral("sourceRowIndex"), 201);
        editedTelemetry.replace(201, tm10Duplicate);
        auto tm1Duplicate = editedTelemetry.at(202).toObject();
        tm1Duplicate.insert(QStringLiteral("id"), QStringLiteral("TM1"));
        tm1Duplicate.insert(QStringLiteral("sourceTableIndex"), 0);
        tm1Duplicate.insert(QStringLiteral("sourceRowIndex"), 202);
        editedTelemetry.replace(202, tm1Duplicate);
        auto noId = editedTelemetry.at(203).toObject();
        noId.insert(QStringLiteral("id"), QString());
        noId.insert(QStringLiteral("sourceTableIndex"), 0);
        noId.insert(QStringLiteral("sourceRowIndex"), 203);
        editedTelemetry.replace(203, noId);
        for (int row = 0; row < editedTelemetry.size(); ++row) {
            auto definition = editedTelemetry.at(row).toObject();
            definition.insert(QStringLiteral("sourceTableIndex"), 0);
            definition.insert(QStringLiteral("sourceRowIndex"), row);
            editedTelemetry.replace(row, definition);
        }
        QJsonObject candidate = sourceProtocol;
        candidate.insert(QStringLiteral("telemetry"), editedTelemetry);

        QJsonObject validationParameters = parameters;
        validationParameters.insert(QStringLiteral("draftId"), draftId);
        validationParameters.insert(QStringLiteral("protocol"), candidate);
        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QString());
        validationParameters.insert(QStringLiteral("issueOffset"), 0);
        validationParameters.insert(QStringLiteral("issueLimit"), 50);
        const QJsonObject validation = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(validation.value(QStringLiteral("errorTotal")).toInt(), 5);
        QCOMPARE(validation.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(validation.value(QStringLiteral("issueTotal")).toInt(), 207);
        QVERIFY(!validation.value(QStringLiteral("valid")).toBool());
        QCOMPARE(validation.value(QStringLiteral("matchedIssueTotal")).toInt(), 5);
        QCOMPARE(validation.value(QStringLiteral("issues")).toArray().size(), 5);

        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("warning"));
        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("所属章节为空"));
        validationParameters.insert(QStringLiteral("issueOffset"), 200);
        const QJsonObject warningTail = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(warningTail.value(QStringLiteral("errorTotal")).toInt(), 5);
        QCOMPARE(warningTail.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(warningTail.value(QStringLiteral("matchedIssueTotal")).toInt(), 202);
        QCOMPARE(warningTail.value(QStringLiteral("issues")).toArray().size(), 2);
        QVERIFY(warningTail.value(QStringLiteral("nextIssueOffset")).isNull());

        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("DUPLICATE_TELEMETRY_ID"));
        validationParameters.insert(QStringLiteral("issueOffset"), 0);
        const QJsonObject duplicateLocations = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(duplicateLocations.value(QStringLiteral("matchedIssueTotal")).toInt(), 4);
        QHash<int, QString> duplicateIdAtRow;
        for (const QJsonValue& value : duplicateLocations.value(QStringLiteral("issues")).toArray()) {
            const QJsonObject issue = value.toObject();
            duplicateIdAtRow.insert(issue.value(QStringLiteral("sourceRowIndex")).toInt(),
                                    issue.value(QStringLiteral("telemetryId")).toString());
            QCOMPARE(issue.value(QStringLiteral("sourceTableIndex")).toInt(), 0);
        }
        QCOMPARE(duplicateIdAtRow.value(201), QStringLiteral("TM10"));
        QCOMPARE(duplicateIdAtRow.value(202), QStringLiteral("TM1"));

        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("TELEMETRY_ID_EMPTY"));
        const QJsonObject noIdLocation = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(noIdLocation.value(QStringLiteral("matchedIssueTotal")).toInt(), 1);
        const QJsonObject noIdIssue = noIdLocation.value(QStringLiteral("issues"))
                                          .toArray().first().toObject();
        QVERIFY(noIdIssue.value(QStringLiteral("telemetryId")).toString().isEmpty());
        QCOMPARE(noIdIssue.value(QStringLiteral("sourceRowIndex")).toInt(), 203);

        QJsonObject confirmParameters = validationParameters;
        confirmParameters.remove(QStringLiteral("issueQuery"));
        confirmParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("warning"));
        confirmParameters.insert(QStringLiteral("saveTo"), QJsonObject{
            {QStringLiteral("sourceId"), QStringLiteral("protocols")},
            {QStringLiteral("relativePath"), QStringLiteral("should-not-save.json")}
        });
        bool blocked = false;
        try {
            service.call(QStringLiteral("tm.protocol.importConfirm"), confirmParameters);
        } catch (const RuntimeError& error) {
            blocked = error.code == QStringLiteral("PROTOCOL_IMPORT_REVIEW_REQUIRED");
        }
        QVERIFY(blocked);
        QVERIFY(!QFile::exists(directory.filePath(QStringLiteral("should-not-save.json"))));

        for (int row = 0; row < editedTelemetry.size(); ++row) {
            auto definition = editedTelemetry.at(row).toObject();
            if (row == 203) definition.insert(QStringLiteral("id"), QStringLiteral("TM204"));
            if (row == 201) definition.insert(QStringLiteral("id"), QStringLiteral("TM202"));
            if (row == 202) definition.insert(QStringLiteral("id"), QStringLiteral("TM203"));
            editedTelemetry.replace(row, definition);
        }
        candidate.insert(QStringLiteral("telemetry"), editedTelemetry);
        validationParameters.insert(QStringLiteral("protocol"), candidate);
        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QString());
        const QJsonObject repaired = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(repaired.value(QStringLiteral("errorTotal")).toInt(), 0);
        QCOMPARE(repaired.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(repaired.value(QStringLiteral("issueTotal")).toInt(), 202);
        QVERIFY(repaired.value(QStringLiteral("valid")).toBool());
        QCOMPARE(repaired.value(QStringLiteral("matchedIssueTotal")).toInt(), 0);
        QVERIFY(repaired.value(QStringLiteral("issues")).toArray().isEmpty());

        const QJsonObject brokenSourceProtocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), QStringLiteral("same-id-protocol")},
            {QStringLiteral("protocolName"), QStringLiteral("重复 ID 来源")},
            {QStringLiteral("telemetry"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("TM1")},
                {QStringLiteral("name"), QStringLiteral("错误位置")},
                {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                {QStringLiteral("streamPosition"), -1},
                {QStringLiteral("declaredLength"), 1},
                {QStringLiteral("sourceTableIndex"), 0},
                {QStringLiteral("sourceRowIndex"), 0}
            }}}
        };
        const QJsonObject protocolSet{
            {QStringLiteral("documentType"), QStringLiteral("vtm.protocol-set")},
            {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
            {QStringLiteral("protocolSetId"), QStringLiteral("cross-source-diagnostic")},
            {QStringLiteral("protocolSetName"), QStringLiteral("跨来源同 ID 定位")},
            {QStringLiteral("sources"), QJsonArray{
                QJsonObject{{QStringLiteral("sourceId"), QStringLiteral("source-A")},
                            {QStringLiteral("groupName"), QStringLiteral("来源 A")},
                            {QStringLiteral("protocol"), brokenSourceProtocol}},
                QJsonObject{{QStringLiteral("sourceId"), QStringLiteral("source-B")},
                            {QStringLiteral("groupName"), QStringLiteral("来源 B")},
                            {QStringLiteral("protocol"), brokenSourceProtocol}}
            }}
        };
        QJsonObject setValidationParameters{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("protocol"), protocolSet},
            {QStringLiteral("issueSeverity"), QStringLiteral("error")},
            {QStringLiteral("issueLimit"), 50}
        };
        const QJsonObject setValidation = service.call(
            QStringLiteral("tm.protocol.validate"), setValidationParameters);
        QCOMPARE(setValidation.value(QStringLiteral("errorTotal")).toInt(), 2);
        const auto setIssues = setValidation.value(QStringLiteral("issues")).toArray();
        QCOMPARE(setIssues.size(), 2);
        QSet<QString> sourceIds;
        for (const QJsonValue& value : setIssues) {
            const QJsonObject issue = value.toObject();
            QCOMPARE(issue.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM1"));
            QCOMPARE(issue.value(QStringLiteral("table_index")).toInt(), 0);
            QCOMPARE(issue.value(QStringLiteral("row_index")).toInt(), 0);
            sourceIds.insert(issue.value(QStringLiteral("sourceId")).toString());
        }
        const QSet<QString> expectedSourceIds{
            QStringLiteral("source-A"), QStringLiteral("source-B")};
        QCOMPARE(sourceIds, expectedSourceIds);
    }
};

QTEST_GUILESS_MAIN(ProtocolIssueQueryTest)
#include "test_tm_protocol_issue_query.moc"
