#include "TmService.h"
#include "ResourceScope.h"
#include "monitoring/MonitoringProfileCodec.h"
#include "RuntimeError.h"
#include <QFile>
#include <QJsonDocument>
#include <QCoreApplication>
#include <QMutex>
#include <QMutexLocker>
#include <QTemporaryDir>
#include <QtTest>
#include <algorithm>

using namespace vtsuite;

class MonitoringRemediationTest final : public QObject {
    Q_OBJECT
private:
    static QJsonObject scope(const QString& root, const QString& modelId = "model-a")
    {
        return {{"modelId", modelId}, {"scope", QJsonObject{
            {"modelId", modelId}, {"rootPath", root},
            {"sources", QJsonArray{QJsonObject{{"id", "tm"}, {"modelId", modelId},
                {"type", "directory"}, {"absolutePath", root}, {"resourceKind", "tm_protocol"}}}}}}};
    }

    static QJsonObject numericField(const QString& id, int position,
                                    const QString& type = "UInt8")
    {
        const int length = type.endsWith("Array") ? 1
            : type == "UInt64" || type == "Int64" || type == "Float64" ? 8
            : type == "UInt32" || type == "Int32" || type == "Float32" ? 4
            : type == "UInt16" || type == "Int16" ? 2 : 1;
        return {{"id", id}, {"name", id}, {"dataType", type},
                {"streamPosition", position}, {"declaredLength", length}};
    }

    static QJsonObject rule(const QString& id, QJsonObject criterion)
    {
        return {{"rule_id", id}, {"name", id}, {"enabled", true},
            {"severity", "WARNING"}, {"alarm_action", "ALARM"},
            {"judgement_interval", QJsonObject{
                {"requirement", "CHECK_ONCE"},
                {"start", QJsonObject{{"type", "IMMEDIATE"}, {"entry_window_ms", 0},
                    {"logic", "AND"}, {"criteria", QJsonArray{}}}},
                {"end", QJsonObject{{"type", "SESSION_END"}, {"logic", "AND"},
                    {"criteria", QJsonArray{}}}}}},
            {"assertion", QJsonObject{{"logic", "AND"},
                {"criteria", QJsonArray{criterion}}}},
            {"timing", QJsonObject{}}};
    }

    static QJsonObject profile(const QString& id, const QJsonArray& rules)
    {
        return {{"document_type", "vtm.monitoring-profile"}, {"schema_version", "1.0"},
            {"profile_id", id}, {"name", id}, {"description", ""},
            {"groups", QJsonArray{QJsonObject{{"group_id", "group-" + id},
                {"name", "rules"}, {"rules", rules}}}}};
    }

    static QJsonObject directCriterion(const QString& id, const QString& telemetryId,
                                       const QString& type = "UInt8", double value = 1)
    {
        return {{"criterion_id", "criterion-" + id}, {"telemetry_id", telemetryId},
            {"telemetry_type", type}, {"op", "greater_equal"}, {"value", value},
            {"value_source", "ENGINEERING"}, {"target_configured", true}};
    }

    static void setIntervalRule(QJsonObject& ruleObject, const QString& key,
                                const QJsonObject& value)
    {
        auto interval = ruleObject.value("judgement_interval").toObject();
        interval.insert(key, value);
        ruleObject.insert("judgement_interval", interval);
    }

    static QJsonObject calculationCriterion(const QString& id, const QString& method,
                                            const QStringList& dependencies)
    {
        return {{"criterion_id", "criterion-" + id}, {"telemetry_type", "Double"},
            {"op", method == "SPREAD" ? "less_equal" : "greater_equal"}, {"value", 1},
            {"value_source", "ENGINEERING"}, {"target_configured", true},
            {"calculation", QJsonObject{{"method", method},
                {"telemetry_ids", QJsonArray::fromStringList(dependencies)}}}};
    }

private slots:
    void initTestCase()
    {
        // Nothing is served outside QTemporaryDir; only the loopback-independent Native service is used.
    }

    void calculatedDependenciesAreValidatedAsInputsInsteadOfComparedWithDoubleResult()
    {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        TmService tm(root.path());
        auto p = scope(root.path());
        QJsonArray telemetry{
            numericField("U8", 0, "UInt8"), numericField("I16", 1, "Int16"),
            numericField("U64", 3, "UInt64"), numericField("F32", 11, "Float32"),
            numericField("F64", 15, "Float64"), numericField("I8", 23, "Int8"),
            numericField("BOOLEAN", 24, "Boolean"), numericField("U16", 25, "UInt16"),
            QJsonObject{{"id", "ENUM"}, {"name", "ENUM"}, {"dataType", "Enum"},
                {"streamPosition", 27}, {"declaredLength", 1}, {"enumMapping", QJsonObject{{"1", "one"}}}},
            numericField("U32", 28, "UInt32"), numericField("ARRAY", 32, "UInt8Array")};
        auto array = telemetry.last().toObject();array["declaredLength"] = 2;array["elementCount"] = 2;array["elementLength"] = 1;telemetry[telemetry.size()-1] = array;
        p["protocol"] = QJsonObject{{"schemaVersion", "2.0"}, {"protocolId", "methods"},
            {"protocolName", "Calculation types"}, {"telemetry", telemetry}};
        p["saveTo"] = QJsonObject{{"sourceId", "tm"}, {"relativePath", "methods.json"}};
        p["activate"] = true;
        QJsonObject created;
        try { created = tm.call("tm.protocol.create", p); }
        catch (const RuntimeError& error) { QFAIL(qPrintable(error.code + ": " + error.message)); }
        catch (const std::exception& error) { QFAIL(error.what()); }
        p.remove("protocol"); p.remove("saveTo"); p.remove("activate");

        struct MethodCase { QString method; QStringList inputs; };
        const QVector<MethodCase> cases{
            {"SUM", {"U8", "I16"}}, {"DIFFERENCE", {"U64", "F32"}},
            {"NORM", {"F32", "F64"}}, {"ABS", {"I8"}},
            {"MAX", {"ENUM", "BOOLEAN"}}, {"MIN", {"BOOLEAN", "U16"}},
            {"SPREAD", {"U8", "U32"}}};
        for (const auto& test : cases) {
            p["profile"] = profile(test.method, {rule(test.method,
                calculationCriterion(test.method, test.method, test.inputs))});
            QJsonObject result;
            try { result = tm.call("tm.monitor.validate", p); }
            catch (const RuntimeError& error) { QFAIL(qPrintable(test.method + ": " + error.code + ": " + error.message)); }
            catch (const std::exception& error) { QFAIL(qPrintable(test.method + ": " + error.what())); }
            QVERIFY2(result.value("validation").toObject().value("status") == "OK",
                qPrintable(test.method + ": " + QString::fromUtf8(QJsonDocument(result).toJson())));
        }

        p["profile"] = profile("array-input", {rule("array-rule",
            calculationCriterion("array-rule", "SUM", {"ARRAY", "U8"}))});
        QJsonObject arrayResult;
        try { arrayResult = tm.call("tm.monitor.validate", p); }
        catch (const RuntimeError& error) { QFAIL(qPrintable("array: " + error.code + ": " + error.message)); }
        catch (const std::exception& error) { QFAIL(qPrintable(QString("array: ") + error.what())); }
        QCOMPARE(arrayResult.value("validation").toObject().value("status").toString(),
                 QString("ERROR"));
        p["profile"] = profile("SPREAD", {rule("SPREAD",
            calculationCriterion("SPREAD", "SPREAD", {"U8", "U32"}))});
        p["profileId"] = "SPREAD";
        try { tm.call("tm.monitor.save", p); }
        catch (const RuntimeError& error) { QFAIL(qPrintable("save: " + error.code + ": " + error.message)); }
        p.remove("profile");
        p["profileId"] = "SPREAD";
        p["resourceId"] = created.value("resourceId");
        try {
            tm.call("tm.monitor.start", p);
            QCOMPARE(tm.call("tm.monitor.status", p).value("runtime").toObject()
                .value("state").toString(), QString("RUNNING"));
            tm.call("tm.monitor.stopAll", p);
        } catch (const RuntimeError& error) { QFAIL(qPrintable("runtime: " + error.code + ": " + error.message)); }
        catch (const std::exception& error) { QFAIL(qPrintable(QString("runtime: ") + error.what())); }
    }

    void sameNamedCalculationRulesReportIssuesAtTheExactCriterionLocation()
    {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        TmService tm(root.path());
        auto p = scope(root.path());
        p["protocol"] = QJsonObject{{"schemaVersion", "2.0"}, {"protocolId", "issue-locations"},
            {"protocolName", "Validation issue locations"},
            {"telemetry", QJsonArray{numericField("A", 0, "Float64")}}};
        p["saveTo"] = QJsonObject{{"sourceId", "tm"}, {"relativePath", "issue-locations.json"}};
        p["activate"] = true;
        tm.call("tm.protocol.create", p);
        p.remove("protocol"); p.remove("saveTo"); p.remove("activate");

        auto validCriterion = calculationCriterion("valid", "SUM", {"A"});
        validCriterion["telemetry_definition_snapshot"] = QJsonObject{{"dependencies",
            QJsonArray{QJsonObject{{"telemetry_id", "A"}, {"fields", QJsonObject{{"dataType", "Float64"}}}}}}};
        auto invalidCriterion = calculationCriterion("invalid", "SUM", {"A"});
        invalidCriterion["telemetry_definition_snapshot"] = QJsonObject{{"dependencies",
            QJsonArray{QJsonObject{{"telemetry_id", "A"}, {"fields", QJsonObject{{"dataType", "Boolean"}}}}}}};
        auto first = rule("rule-valid", validCriterion); first["name"] = "重复规则";
        auto second = rule("rule-invalid", invalidCriterion); second["name"] = "重复规则";
        auto draft = profile("same-name-rules", {first, second});
        draft["telemetry_protocol"] = tm.call("tm.monitor.list", p).value("binding").toObject();
        p["profile"] = draft;
        const auto validation = tm.call("tm.monitor.validate", p).value("validation").toObject();
        QCOMPARE(validation.value("status").toString(), QString("ERROR"));
        QCOMPARE(validation.value("errors").toArray().size(), 1);
        QCOMPARE(validation.value("errors").toArray().first().toString(),
                 QString("重复规则：计算输入 A 的类型不再兼容。"));

        const auto issues = validation.value("issues").toArray();
        QCOMPARE(issues.size(), 1);
        const auto issue = issues.first().toObject();
        QCOMPARE(issue.value("severity").toString(), QString("error"));
        QCOMPARE(issue.value("message").toString(), validation.value("errors").toArray().first().toString());
        const auto location = issue.value("location").toObject();
        QCOMPARE(location.value("ruleId").toString(), QString("rule-invalid"));
        QCOMPARE(location.value("ruleName").toString(), QString("重复规则"));
        QCOMPARE(location.value("criterionId").toString(), QString("criterion-invalid"));
        QCOMPARE(location.value("section").toString(), QString("assertion"));
        QCOMPARE(location.value("field").toString(), QString("telemetry"));
        QCOMPARE(location.value("telemetryId").toString(), QString("A"));
    }

    void rawDecimalAndHexTargetsRoundTripWithoutDoubleConversion()
    {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        TmService tm(root.path());
        auto p = scope(root.path());
        p["protocol"] = QJsonObject{{"schemaVersion", "2.0"}, {"protocolId", "raw"},
            {"protocolName", "Raw precision"}, {"telemetry", QJsonArray{numericField("RAW64", 0, "UInt64")}}};
        p["saveTo"] = QJsonObject{{"sourceId", "tm"}, {"relativePath", "raw.json"}};
        p["activate"] = true;
        const auto created = tm.call("tm.protocol.create", p);
        p.remove("protocol"); p.remove("saveTo"); p.remove("activate");
        const QStringList targets{"9007199254740993", "18446744073709551615", "0xFFFFFFFFFFFFFFFF"};
        for (int index = 0; index < targets.size(); ++index) {
            const QString id = QString("raw-").append(QString::number(index));
            auto criterion = directCriterion(id, "RAW64", "UInt64");
            criterion.remove("value"); criterion["value_source"] = "RAW";
            criterion["raw_target"] = targets.at(index); criterion["target_configured"] = true;
            p["profile"] = profile(id, {rule(id, criterion)});
        p["profileId"] = id;
        QJsonObject saved;
        try { saved = tm.call("tm.monitor.save", p); }
        catch (const RuntimeError& error) { QFAIL(qPrintable(error.code + ": " + error.message)); }
            QVERIFY2(saved.value("status") == "OK", qPrintable(QJsonDocument(saved).toJson()));
            const auto roundtrip = tm.call("tm.monitor.get", p).value("profile").toObject();
            const auto stored = roundtrip.value("groups").toArray().first().toObject()
                .value("rules").toArray().first().toObject().value("assertion").toObject()
                .value("criteria").toArray().first().toObject();
            QCOMPARE(stored.value("value_source").toString(), QString("RAW"));
            QCOMPARE(stored.value("raw_target").toString(), targets.at(index));
            QVERIFY(!stored.contains("value"));
            p.remove("profileId");
        }
        p["resourceId"] = created.value("resourceId");
    }

    void inactiveConditionDraftsMayReferToRemovedTelemetryAndRemainSaved()
    {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        TmService tm(root.path());
        auto p = scope(root.path());
        p["protocol"] = QJsonObject{{"schemaVersion", "2.0"}, {"protocolId", "draft"},
            {"protocolName", "Inactive criteria"}, {"telemetry", QJsonArray{numericField("A", 0)}}};
        p["saveTo"] = QJsonObject{{"sourceId", "tm"}, {"relativePath", "inactive.json"}};
        p["activate"] = true;
        tm.call("tm.protocol.create", p);
        const QString missingStart = "REMOVED_START", missingEnd = "REMOVED_END";
        for (bool enabled : {true, false}) {
            const QString id = enabled ? "inactive-interval" : "disabled-rule";
            auto r = rule(id, directCriterion(id, "A"));
            r["enabled"] = enabled;
            auto start = r.value("judgement_interval").toObject().value("start").toObject();
            start["criteria"] = QJsonArray{directCriterion(id + "-start", missingStart)};
            setIntervalRule(r, "start", start);
            auto end = r.value("judgement_interval").toObject().value("end").toObject();
            end["criteria"] = QJsonArray{directCriterion(id + "-end", missingEnd)};
            setIntervalRule(r, "end", end);
            p["profile"] = profile(id, {r});
            QJsonObject validation;
            try { validation = tm.call("tm.monitor.validate", p).value("validation").toObject(); }
            catch (const RuntimeError& error) { QFAIL(qPrintable(id + ": " + error.code + ": " + error.message)); }
            QCOMPARE(validation.value("status").toString(), QString("OK"));
            tm.call("tm.monitor.save", p);
            if (enabled) {
                p["profileId"] = id;
                QJsonObject started;
                try { started = tm.call("tm.monitor.start", p); }
                catch (const RuntimeError& error) { QFAIL(qPrintable(id + ": " + error.code + ": " + error.message)); }
                QCOMPARE(started.value("status").toString(), QString("OK"));
                tm.call("tm.monitor.stop", p);
                p.remove("profileId");
            }
        }
        auto active = rule("active-invalid", directCriterion("active", "A"));
        auto start = active.value("judgement_interval").toObject().value("start").toObject();
        start["type"] = "CONDITION";
        start["criteria"] = QJsonArray{directCriterion("missing", missingStart)};
        setIntervalRule(active, "start", start);
        p["profile"] = profile("active-invalid", {active});
        QCOMPARE(tm.call("tm.monitor.validate", p).value("validation").toObject()
            .value("status").toString(), QString("ERROR"));
    }

    void occurrenceAcknowledgementExcludesRecoveryAndWorksAfterStop()
    {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        QMutex mutex;
        QJsonArray published;
        TmService tm(root.path(), [&mutex, &published](QJsonObject event) {
            QMutexLocker guard(&mutex); published.append(event);
        });
        auto p = scope(root.path());
        p["protocol"] = QJsonObject{{"schemaVersion", "2.0"}, {"protocolId", "alarm"},
            {"protocolName", "Alarm acknowledgement"}, {"telemetry", QJsonArray{numericField("A", 0)}}};
        p["saveTo"] = QJsonObject{{"sourceId", "tm"}, {"relativePath", "alarm.json"}};
        p["activate"] = true;
        tm.call("tm.protocol.create", p);
        auto alarmRule = rule("alarm-rule", directCriterion("alarm", "A", "UInt8", 10));
        auto alarmInterval = alarmRule.value("judgement_interval").toObject();
        alarmInterval["requirement"] = "HOLD";
        alarmRule["judgement_interval"] = alarmInterval;
        p["profile"] = profile("alarm-profile", {alarmRule});
        tm.call("tm.monitor.save", p);
        p.remove("profile"); p["profileId"] = "alarm-profile";
        tm.call("tm.monitor.start", p);
        const auto initialWorkspace = tm.call("tm.monitor.workspace", p);
        QCOMPARE(initialWorkspace.value("activeCount").toInt(), 1);
        QCOMPARE(initialWorkspace.value("activeProfileIds").toArray().first().toString(), QString("alarm-profile"));
        const auto workspaceSession = initialWorkspace.value("sessions").toArray().first().toObject();
        QCOMPARE(workspaceSession.value("profileName").toString(), QString("alarm-profile"));
        QVERIFY(!workspaceSession.value("startedAt").toString().isEmpty());
        QVERIFY(workspaceSession.value("rules").isArray());
        auto decoded = p;
        decoded["hex"] = "05"; decoded["apply"] = true;
        tm.call("tm.decode", decoded);
        const auto occurrences = tm.call("tm.monitor.events", p).value("events").toArray();
        auto occurrenceId = QString();
        for (const auto& event : occurrences) {
            const auto value = event.toObject();
            if (value.value("needs_acknowledgement").toBool() && !value.value("acknowledged").toBool())
                occurrenceId = value.value("event_id").toString();
        }
        QVERIFY(!occurrenceId.isEmpty());
        decoded["hex"] = "14"; tm.call("tm.decode", decoded);
        const auto rows = tm.call("tm.monitor.events", p).value("events").toArray();
        QString recoveryId;
        for (const auto& event : rows) {
            const auto value=event.toObject();
            if (value.value("kind") == "ALARM_RECOVERED") {
                recoveryId = value.value("event_id").toString();
                QVERIFY(!value.value("needs_acknowledgement").toBool());
            }
            if(value.value("event_id")==occurrenceId)QVERIFY(value.value("needs_acknowledgement").toBool());
        }
        QVERIFY(!recoveryId.isEmpty());
        auto allEvents=p;allEvents.remove("profileId");
        const auto crossProfileEvents=tm.call("tm.monitor.events",allEvents).value("events").toArray();
        QVERIFY(std::any_of(crossProfileEvents.cbegin(),crossProfileEvents.cend(),[&](const QJsonValue& value){return value.toObject().value("profile_id")=="alarm-profile";}));
        QVERIFY(std::any_of(crossProfileEvents.cbegin(),crossProfileEvents.cend(),[](const QJsonValue& value){return value.toObject().value("needs_acknowledgement").isBool();}));
        bool rejected = false;
        try { auto invalid = p; invalid["eventId"] = recoveryId; tm.call("tm.monitor.acknowledge", invalid); }
        catch (const RuntimeError& e) { rejected = e.code == "MONITOR_ACK_FAILED"; }
        QVERIFY(rejected);
        tm.call("tm.monitor.stop", p);
        auto history = p; history["eventId"] = occurrenceId;
        QCOMPARE(tm.call("tm.monitor.acknowledge", history).value("status").toString(), QString("OK"));
        const auto pending = tm.call("tm.monitor.status", p).value("historicalPendingAlarmCount").toInt();
        QCOMPARE(pending, 0);
        bool occurrenceMarkedPending = false;
        for (const auto& event : tm.call("tm.monitor.events", p).value("events").toArray()) {
            const auto row = event.toObject();
            if (row.value("event_id") == occurrenceId) {
                QVERIFY(row.value("acknowledged").toBool());
                QVERIFY(!row.value("needs_acknowledgement").toBool());
                occurrenceMarkedPending = true;
            }
        }
        QVERIFY(occurrenceMarkedPending);
        const auto stoppedWorkspace=tm.call("tm.monitor.workspace",p);
        QCOMPARE(stoppedWorkspace.value("activeCount").toInt(), 0);
        QMutexLocker guard(&mutex);
        bool sawAcknowledge = false;
        for (const auto& event : published) sawAcknowledge |= event.toObject().value("status") == "ALARM_ACKNOWLEDGED";
        QVERIFY(sawAcknowledge);
    }
};

int main(int argc,char** argv){QCoreApplication app(argc,argv);MonitoringRemediationTest test;return QTest::qExec(&test,argc,argv);}
#include "test_monitoring_remediation.moc"
