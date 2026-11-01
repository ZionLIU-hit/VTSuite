#pragma once

#include <QJsonObject>
#include <QString>

#include <functional>
#include <optional>

// Canonical packet and telemetry decode condition AST.
//
// Criterion: {"kind":"criterion", "telemetryId":"...",
//            "operator":"=", "value":"..."}
// Groups:    {"kind":"all"|"any", "children":[...]}
class ProtocolCondition final
{
public:
    enum class Truth { True, False, Unknown };
    using RawValueResolver = std::function<QString(const QString& telemetryId)>;
    using EnumLabelResolver = std::function<std::optional<QString>(
        const QString& telemetryId, const QString& rawValue)>;

    // Empty input is the representation of an unconditional definition.
    // Legacy single-criterion objects with telemetryId/operation/value are
    // accepted and converted to the canonical criterion form.
    static bool normalize(const QJsonObject& condition,
                          QJsonObject* normalized,
                          QString* error = nullptr);

    static QString summary(const QJsonObject& condition);
    // Conservative structural implication; fieldKey maps packet-qualified
    // IDs onto the same confirmed raw-field identity during route planning.
    static bool implies(const QJsonObject& narrower, const QJsonObject& broader,
                        const RawValueResolver& fieldKey = {});
    static Truth evaluate(const QJsonObject& condition,
                          const RawValueResolver& rawResolver,
                          const EnumLabelResolver& enumLabelResolver = {});
private:
    friend class LegacyFrameDecoder;
    // Decoder configuration has already validated and normalized these ASTs.
    // Keep the same evaluation semantics without rebuilding the AST per packet.
    static Truth evaluateNormalized(const QJsonObject& condition,
                                    const RawValueResolver& rawResolver,
                                    const EnumLabelResolver& enumLabelResolver);
};
