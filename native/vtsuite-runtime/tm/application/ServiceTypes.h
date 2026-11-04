#pragma once

#include "TelemetryTypes.h"

#include <QJsonObject>
#include <QJsonArray>
#include <QStringList>
#include <utility>

enum class ErrorCode
{
    None,
    InvalidArgument,
    MethodNotFound,
    ProtocolNotLoaded,
    TelemetryIdNotFound,
    DataSourceAlreadyRunning,
    DataSourceNotRunning,
    PermissionDenied,
    CommandIdConflict,
    DocxFileNotFound,
    DocxParseFailed,
    XlsFileNotFound,
    XlsParseFailed,
    XmlFileNotFound,
    XmlParseFailed,
    ProtocolTableNotFound,
    ProtocolHeaderUnrecognized,
    ProtocolImportHasErrors,
    ProtocolImportNotConfirmed,
    EnumMappingAmbiguous,
    UnsupportedProtocolType,
    TestSpecNotFound,
    TestSpecParseFailed,
    TestSpecNotConfirmed,
    TestRuleInvalid,
    TestRuleTelemetryNotFound,
    TestRunAlreadyActive,
    TestRunNotActive,
    TestEventNotFound,
    TestDataIndeterminate,
    CounterIncrementAmbiguous,
    ReportExportFailed,
    RecordingAlreadyActive,
    RecordingNotActive,
    RecordingExportFailed,
    ProtocolDraftNotFound,
    ProtocolDraftConflict,
    ProtocolDraftValidationFailed,
    ProtocolPublishFailed,
    MonitoringSessionLost,
    InternalError
};

inline QString errorCodeString(ErrorCode code)
{
    switch (code) {
    case ErrorCode::None: return {};
    case ErrorCode::InvalidArgument: return QStringLiteral("INVALID_ARGUMENT");
    case ErrorCode::MethodNotFound: return QStringLiteral("METHOD_NOT_FOUND");
    case ErrorCode::ProtocolNotLoaded: return QStringLiteral("PROTOCOL_NOT_LOADED");
    case ErrorCode::TelemetryIdNotFound: return QStringLiteral("TELEMETRY_ID_NOT_FOUND");
    case ErrorCode::DataSourceAlreadyRunning: return QStringLiteral("DATA_SOURCE_ALREADY_RUNNING");
    case ErrorCode::DataSourceNotRunning: return QStringLiteral("DATA_SOURCE_NOT_RUNNING");
    case ErrorCode::PermissionDenied: return QStringLiteral("PERMISSION_DENIED");
    case ErrorCode::CommandIdConflict: return QStringLiteral("COMMAND_ID_CONFLICT");
    case ErrorCode::DocxFileNotFound: return QStringLiteral("DOCX_FILE_NOT_FOUND");
    case ErrorCode::DocxParseFailed: return QStringLiteral("DOCX_PARSE_FAILED");
    case ErrorCode::XlsFileNotFound: return QStringLiteral("XLS_FILE_NOT_FOUND");
    case ErrorCode::XlsParseFailed: return QStringLiteral("XLS_PARSE_FAILED");
    case ErrorCode::XmlFileNotFound: return QStringLiteral("XML_FILE_NOT_FOUND");
    case ErrorCode::XmlParseFailed: return QStringLiteral("XML_PARSE_FAILED");
    case ErrorCode::ProtocolTableNotFound: return QStringLiteral("PROTOCOL_TABLE_NOT_FOUND");
    case ErrorCode::ProtocolHeaderUnrecognized: return QStringLiteral("PROTOCOL_HEADER_UNRECOGNIZED");
    case ErrorCode::ProtocolImportHasErrors: return QStringLiteral("PROTOCOL_IMPORT_HAS_ERRORS");
    case ErrorCode::ProtocolImportNotConfirmed: return QStringLiteral("PROTOCOL_IMPORT_NOT_CONFIRMED");
    case ErrorCode::EnumMappingAmbiguous: return QStringLiteral("ENUM_MAPPING_AMBIGUOUS");
    case ErrorCode::UnsupportedProtocolType: return QStringLiteral("UNSUPPORTED_PROTOCOL_TYPE");
    case ErrorCode::TestSpecNotFound: return QStringLiteral("TEST_SPEC_NOT_FOUND");
    case ErrorCode::TestSpecParseFailed: return QStringLiteral("TEST_SPEC_PARSE_FAILED");
    case ErrorCode::TestSpecNotConfirmed: return QStringLiteral("TEST_SPEC_NOT_CONFIRMED");
    case ErrorCode::TestRuleInvalid: return QStringLiteral("TEST_RULE_INVALID");
    case ErrorCode::TestRuleTelemetryNotFound: return QStringLiteral("TEST_RULE_TELEMETRY_NOT_FOUND");
    case ErrorCode::TestRunAlreadyActive: return QStringLiteral("TEST_RUN_ALREADY_ACTIVE");
    case ErrorCode::TestRunNotActive: return QStringLiteral("TEST_RUN_NOT_ACTIVE");
    case ErrorCode::TestEventNotFound: return QStringLiteral("TEST_EVENT_NOT_FOUND");
    case ErrorCode::TestDataIndeterminate: return QStringLiteral("TEST_DATA_INDETERMINATE");
    case ErrorCode::CounterIncrementAmbiguous:
        return QStringLiteral("COUNTER_INCREMENT_AMBIGUOUS");
    case ErrorCode::ReportExportFailed: return QStringLiteral("REPORT_EXPORT_FAILED");
    case ErrorCode::RecordingAlreadyActive: return QStringLiteral("RECORDING_ALREADY_ACTIVE");
    case ErrorCode::RecordingNotActive: return QStringLiteral("RECORDING_NOT_ACTIVE");
    case ErrorCode::RecordingExportFailed: return QStringLiteral("RECORDING_EXPORT_FAILED");
    case ErrorCode::ProtocolDraftNotFound: return QStringLiteral("PROTOCOL_DRAFT_NOT_FOUND");
    case ErrorCode::ProtocolDraftConflict: return QStringLiteral("CONFLICT");
    case ErrorCode::ProtocolDraftValidationFailed:
        return QStringLiteral("PROTOCOL_DRAFT_VALIDATION_FAILED");
    case ErrorCode::ProtocolPublishFailed: return QStringLiteral("PROTOCOL_PUBLISH_FAILED");
    case ErrorCode::MonitoringSessionLost: return QStringLiteral("MONITORING_SESSION_LOST");
    case ErrorCode::InternalError: return QStringLiteral("INTERNAL_ERROR");
    }
    return QStringLiteral("INTERNAL_ERROR");
}

struct ServiceError
{
    ErrorCode code = ErrorCode::None;
    QString message;
    QJsonObject details;
};

template<typename T>
struct Result
{
    bool success = false;
    T value{};
    ServiceError error;

    static Result<T> ok(T result)
    {
        Result<T> out;
        out.success = true;
        out.value = std::move(result);
        return out;
    }

    static Result<T> fail(ErrorCode code, QString message, QJsonObject details = {})
    {
        Result<T> out;
        out.error = {code, std::move(message), std::move(details)};
        return out;
    }
};

struct CommandResult
{
    bool success = false;
    QJsonObject data;
    ServiceError error;
    bool replayed = false;

    static CommandResult ok(QJsonObject data = {})
    {
        CommandResult result;
        result.success = true;
        result.data = std::move(data);
        return result;
    }

    static CommandResult fail(ErrorCode code, QString message, QJsonObject details = {})
    {
        CommandResult result;
        result.error = {code, std::move(message), std::move(details)};
        return result;
    }
};

enum class DataSourceState { Stopped, Starting, Running, Stopping, Error };
enum class AgentRole { Viewer, Operator, Designer, Publisher };

inline QString dataSourceStateString(DataSourceState state)
{
    switch (state) {
    case DataSourceState::Stopped: return QStringLiteral("Stopped");
    case DataSourceState::Starting: return QStringLiteral("Starting");
    case DataSourceState::Running: return QStringLiteral("Running");
    case DataSourceState::Stopping: return QStringLiteral("Stopping");
    case DataSourceState::Error: return QStringLiteral("Error");
    }
    return QStringLiteral("Error");
}

struct CommandContext
{
    QString commandId;
    QString source;
    QString agentId;
    QString sessionId;
};

struct DataSourceConfig
{
    int pointCount = 2000;
    double rateHz = 30.0;
    quint32 randomSeed = 12345;
    QString profile = QStringLiteral("dynamic");
};

struct UdpDataSourceConfig
{
    QString listenAddress = QStringLiteral("0.0.0.0");
    QString multicastGroup = QStringLiteral("224.10.1.24");
    int port = 50001;
    int dynamicsPort = 30005;
    bool mainEnabled = true;
    bool dynamicsEnabled = true;
    QString networkInterfaceName;
    bool shareAddress = true;
};

struct TelemetryFilter
{
    QString search;
    QString subsystem;
    int offset = 0;
    int limit = 200;
};

struct TelemetrySample
{
    QString id;
    QString name;
    QString unit;
    double value = 0.0;
    double rawValue = 0.0;
    QString rawHex;
    QString sourceRawHex;
    QString sourceFieldId;
    QString sourceFieldName;
    QString bitRange;
    QString description;
    QString engineeringText;
    QJsonArray subfields;
    DataQuality quality = DataQuality::Invalid;
    AlarmLevel alarmLevel = AlarmLevel::Normal;
    qint64 sourceTimestampNs = 0;
    qint64 receiveTimestampNs = 0;
    qint64 ageMs = 0;
    quint64 sequence = 0;
};

struct SystemStatus
{
    bool protocolLoaded = false;
    bool protocolReady = false;
    QString protocolPath;
    // These dimensions intentionally remain independent: a running data
    // source is not evidence that the local Agent transport or protocol
    // binding failed, and a rejected business request is not a disconnect.
    QString transportState = QStringLiteral("CONNECTED");
    QString protocolBindingState = QStringLiteral("UNBOUND");
    int telemetryPointCount = 0;
    DataSourceState dataSourceState = DataSourceState::Stopped;
    QString testRunState = QStringLiteral("IDLE");
    QString lastRequestError;
    QString dataSourceType = QStringLiteral("none");
    double configuredRateHz = 0.0;
    quint16 configuredUdpPort = 0;
    quint16 configuredDynamicsPort = 0;
    quint16 localUdpPort = 0;
    quint16 localDynamicsPort = 0;
    bool mainUdpEnabled = false;
    bool dynamicsUdpEnabled = false;
    bool mainUdpRunning = false;
    bool dynamicsUdpRunning = false;
    quint64 generatedBatches = 0;
    quint64 appliedBatches = 0;
    quint64 totalValueUpdates = 0;
    quint64 invalidUpdates = 0;
    quint64 receivedDatagrams = 0;
    quint64 receivedMainDatagrams = 0;
    quint64 receivedDynamicsDatagrams = 0;
    quint64 decodedMainPackets = 0;
    quint64 decodedDynamicsPackets = 0;
    quint64 rejectedPackets = 0;
    quint64 rejectedMainPackets = 0;
    quint64 rejectedDynamicsPackets = 0;
    double averageBatchTimeMs = 0.0;
    double maximumBatchTimeMs = 0.0;
    QJsonObject historyObservations;
};

inline QString dataQualityString(DataQuality quality)
{
    switch (quality) {
    case DataQuality::Invalid: return QStringLiteral("invalid");
    case DataQuality::Valid: return QStringLiteral("valid");
    case DataQuality::Stale: return QStringLiteral("stale");
    case DataQuality::ParseError: return QStringLiteral("parse_error");
    }
    return QStringLiteral("invalid");
}

inline QString alarmLevelString(AlarmLevel level)
{
    switch (level) {
    case AlarmLevel::Normal: return QStringLiteral("normal");
    case AlarmLevel::Warning: return QStringLiteral("warning");
    case AlarmLevel::Critical: return QStringLiteral("critical");
    }
    return QStringLiteral("normal");
}
