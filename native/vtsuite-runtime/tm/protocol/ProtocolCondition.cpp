#include "ProtocolCondition.h"

#include <QJsonArray>
#include <QJsonValue>
#include <QSet>
#include <QStringList>

#include <cmath>
#include <limits>
#include <optional>

namespace {

bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QString scalarText(const QJsonValue& value)
{
    if (value.isString()) return value.toString();
    if (!value.isDouble()) return {};
    const double number = value.toDouble();
    if (!std::isfinite(number)) return {};
    const qint64 integer = value.toInteger(std::numeric_limits<qint64>::min());
    if (static_cast<double>(integer) == number) {
        return QString::number(integer);
    }
    return QString::number(number, 'g', 17);
}

QString canonicalOperator(QString operation)
{
    operation = operation.trimmed();
    if (operation.isEmpty() || operation == QStringLiteral("==")
        || operation.compare(QStringLiteral("等于"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("equal"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("equals"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("eq"), Qt::CaseInsensitive) == 0)
        return QStringLiteral("=");
    if (operation == QStringLiteral("<>") || operation == QStringLiteral("不等于")
        || operation == QStringLiteral("不等")
        || operation.compare(QStringLiteral("not equal"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("ne"), Qt::CaseInsensitive) == 0)
        return QStringLiteral("!=");
    if (operation == QStringLiteral("大于")
        || operation.compare(QStringLiteral("greater than"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("gt"), Qt::CaseInsensitive) == 0)
        return QStringLiteral(">");
    if (operation == QStringLiteral("小于")
        || operation.compare(QStringLiteral("less than"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("lt"), Qt::CaseInsensitive) == 0)
        return QStringLiteral("<");
    if (operation == QStringLiteral("大于等于")
        || operation.compare(QStringLiteral("greater than or equal"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("ge"), Qt::CaseInsensitive) == 0)
        return QStringLiteral(">=");
    if (operation == QStringLiteral("小于等于")
        || operation.compare(QStringLiteral("less than or equal"), Qt::CaseInsensitive) == 0
        || operation.compare(QStringLiteral("le"), Qt::CaseInsensitive) == 0)
        return QStringLiteral("<=");
    if (operation == QStringLiteral("=") || operation == QStringLiteral("!=")
        || operation == QStringLiteral(">") || operation == QStringLiteral("<")
        || operation == QStringLiteral(">=") || operation == QStringLiteral("<="))
        return operation;
    return {};
}

bool normalizedNode(const QJsonObject& input, QJsonObject* output,
                    QString* error, int depth)
{
    if (depth > 64) return fail(error, QStringLiteral("Condition 嵌套深度超过 64。"));
    if (!output) return fail(error, QStringLiteral("Condition 输出参数为空。"));
    if (input.isEmpty()) {
        *output = {};
        return true;
    }

    const bool legacySimple = input.value(QStringLiteral("kind")).toString().trimmed().isEmpty()
        && input.contains(QStringLiteral("telemetryId"));
    QString kind = input.value(QStringLiteral("kind")).toString().trimmed().toLower();
    if (kind.isEmpty() && input.contains(QStringLiteral("telemetryId")))
        kind = QStringLiteral("criterion"); // old packet condition

    if (kind == QStringLiteral("criterion")) {
        for (auto it = input.constBegin(); it != input.constEnd(); ++it) {
            if (!QSet<QString>{QStringLiteral("kind"), QStringLiteral("telemetryId"),
                    QStringLiteral("operator"), QStringLiteral("operation"),
                    QStringLiteral("value")}.contains(it.key()))
                return fail(error, QStringLiteral("Condition Criterion 包含未知字段“%1”。")
                                      .arg(it.key()));
        }
        const QString telemetryId = input.value(QStringLiteral("telemetryId")).toString().trimmed();
        const QString sourceOperator = input.contains(QStringLiteral("operator"))
            ? input.value(QStringLiteral("operator")).toString()
            : input.value(QStringLiteral("operation")).toString();
        const QString operation = canonicalOperator(sourceOperator);
        const QString value = scalarText(input.value(QStringLiteral("value")));
        if (telemetryId.isEmpty())
            return fail(error, QStringLiteral("Condition Criterion 缺少 telemetryId。"));
        if (operation.isEmpty() || (sourceOperator.trimmed().isEmpty() && !legacySimple))
            return fail(error, QStringLiteral("Condition Criterion 的运算符无法识别：%1")
                                  .arg(sourceOperator));
        const QJsonValue sourceValue = input.value(QStringLiteral("value"));
        if (!input.contains(QStringLiteral("value"))
            || (!sourceValue.isString() && !sourceValue.isDouble())
            || value.trimmed().isEmpty())
            return fail(error, QStringLiteral("Condition Criterion 缺少有效 value。"));
        *output = QJsonObject{{QStringLiteral("kind"), QStringLiteral("criterion")},
                              {QStringLiteral("telemetryId"), telemetryId},
                              {QStringLiteral("operator"), operation},
                              {QStringLiteral("value"), value}};
        return true;
    }

    if (kind != QStringLiteral("all") && kind != QStringLiteral("any"))
        return fail(error, QStringLiteral("Condition 类型无法识别：%1").arg(kind));
    for (auto it = input.constBegin(); it != input.constEnd(); ++it) {
        if (it.key() != QStringLiteral("kind") && it.key() != QStringLiteral("children"))
            return fail(error, QStringLiteral("Condition %1 节点包含未知字段“%2”。")
                                  .arg(kind, it.key()));
    }
    const QJsonValue childrenValue = input.value(QStringLiteral("children"));
    if (!childrenValue.isArray() || childrenValue.toArray().isEmpty())
        return fail(error, QStringLiteral("Condition %1 节点必须包含至少一个子条件。")
                              .arg(kind));
    QJsonArray children;
    for (const QJsonValue& childValue : childrenValue.toArray()) {
        if (!childValue.isObject())
            return fail(error, QStringLiteral("Condition %1 的子条件必须是对象。")
                                  .arg(kind));
        QJsonObject child;
        if (!normalizedNode(childValue.toObject(), &child, error, depth + 1)) return false;
        if (child.isEmpty())
            return fail(error, QStringLiteral("Condition %1 不能包含空条件。").arg(kind));
        // AND/OR are associative. Flatten only the same operator so mixed
        // groups retain their precedence and unknown-data behavior.
        if (child.value(QStringLiteral("kind")).toString() == kind) {
            for (const QJsonValue& grandchild : child.value(QStringLiteral("children")).toArray())
                children.append(grandchild);
        } else {
            children.append(child);
        }
    }
    *output = QJsonObject{{QStringLiteral("kind"), kind},
                          {QStringLiteral("children"), children}};
    return true;
}

struct Decimal
{
    int sign = 0;
    QString digits;
    qint64 scale = 0;
    qint64 magnitude = 0;
};

bool parseDecimal(const QString& input, Decimal* result)
{
    if (!result) return false;
    const QString text = input.trimmed();
    if (text.isEmpty()) return false;

    int prefix = 0;
    bool negativeHex = false;
    if (text.startsWith(QLatin1Char('+')) || text.startsWith(QLatin1Char('-'))) {
        negativeHex = text.startsWith(QLatin1Char('-'));
        prefix = 1;
    }
    if (text.mid(prefix).startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
        bool ok = false;
        const qulonglong value = text.mid(prefix + 2).toULongLong(&ok, 16);
        if (!ok) return false;
        QString decimal = QString::number(value);
        if (negativeHex && value != 0) decimal.prepend(QLatin1Char('-'));
        return parseDecimal(decimal, result);
    }

    int position = 0;
    int sign = 1;
    if (text.at(position) == QLatin1Char('+') || text.at(position) == QLatin1Char('-')) {
        if (text.at(position) == QLatin1Char('-')) sign = -1;
        ++position;
    }
    if (position >= text.size()) return false;

    QString digits;
    qint64 fractionDigits = 0;
    bool sawDigit = false;
    bool sawDecimalPoint = false;
    for (; position < text.size(); ++position) {
        const QChar character = text.at(position);
        if (character >= QLatin1Char('0') && character <= QLatin1Char('9')) {
            digits.append(character);
            sawDigit = true;
            if (sawDecimalPoint) ++fractionDigits;
            continue;
        }
        if (character == QLatin1Char('.') && !sawDecimalPoint) {
            sawDecimalPoint = true;
            continue;
        }
        break;
    }
    if (!sawDigit) return false;

    qint64 exponent = 0;
    if (position < text.size()) {
        if (text.at(position) != QLatin1Char('e') && text.at(position) != QLatin1Char('E'))
            return false;
        ++position;
        const QString exponentText = text.mid(position);
        bool exponentOk = false;
        exponent = exponentText.toLongLong(&exponentOk);
        if (!exponentOk || exponent < -1000000 || exponent > 1000000) return false;
        position = text.size();
    }
    if (position != text.size()) return false;

    int firstNonZero = 0;
    while (firstNonZero < digits.size() && digits.at(firstNonZero) == QLatin1Char('0'))
        ++firstNonZero;
    if (firstNonZero == digits.size()) {
        *result = {};
        return true;
    }
    digits.remove(0, firstNonZero);

    qint64 scale = exponent - fractionDigits;
    while (digits.size() > 1 && digits.endsWith(QLatin1Char('0'))) {
        digits.chop(1);
        ++scale;
    }
    *result = {sign, digits, scale, static_cast<qint64>(digits.size()) + scale};
    return true;
}

int compareDecimal(const Decimal& left, const Decimal& right)
{
    if (left.sign != right.sign) return left.sign < right.sign ? -1 : 1;
    if (left.sign == 0) return 0;
    int comparison = 0;
    if (left.magnitude != right.magnitude) {
        comparison = left.magnitude < right.magnitude ? -1 : 1;
    } else {
        const int length = qMax(left.digits.size(), right.digits.size());
        for (int index = 0; index < length; ++index) {
            const QChar leftDigit = index < left.digits.size()
                ? left.digits.at(index) : QLatin1Char('0');
            const QChar rightDigit = index < right.digits.size()
                ? right.digits.at(index) : QLatin1Char('0');
            if (leftDigit == rightDigit) continue;
            comparison = leftDigit < rightDigit ? -1 : 1;
            break;
        }
    }
    return left.sign < 0 ? -comparison : comparison;
}

ProtocolCondition::Truth evaluateNode(const QJsonObject& condition,
                                      const ProtocolCondition::RawValueResolver& rawResolver,
                                      const ProtocolCondition::EnumLabelResolver& enumLabelResolver)
{
    const QString kind = condition.value(QStringLiteral("kind")).toString();
    if (kind == QStringLiteral("criterion")) {
        const QString telemetryId = condition.value(QStringLiteral("telemetryId")).toString();
        const QString actual = rawResolver ? rawResolver(telemetryId).trimmed() : QString{};
        if (actual.isEmpty()) return ProtocolCondition::Truth::Unknown;
        const QString expected = condition.value(QStringLiteral("value")).toString();
        const QString operation = condition.value(QStringLiteral("operator")).toString();
        Decimal actualNumber;
        Decimal expectedNumber;
        int comparison = 0;
        if (parseDecimal(actual, &actualNumber) && parseDecimal(expected, &expectedNumber)) {
            comparison = compareDecimal(actualNumber, expectedNumber);
        } else if ((operation == QStringLiteral("=") || operation == QStringLiteral("!="))
                   && parseDecimal(actual, &actualNumber)) {
            if (!enumLabelResolver) return ProtocolCondition::Truth::Unknown;
            const std::optional<QString> label = enumLabelResolver(telemetryId, actual);
            if (!label.has_value()) return ProtocolCondition::Truth::Unknown;
            comparison = QString::compare(*label, expected, Qt::CaseSensitive);
        } else if (operation == QStringLiteral("=") || operation == QStringLiteral("!=")) {
            comparison = QString::compare(actual, expected, Qt::CaseSensitive);
        } else {
            return ProtocolCondition::Truth::Unknown;
        }
        const bool matched = operation == QStringLiteral("=") ? comparison == 0
            : operation == QStringLiteral("!=") ? comparison != 0
            : operation == QStringLiteral(">") ? comparison > 0
            : operation == QStringLiteral("<") ? comparison < 0
            : operation == QStringLiteral(">=") ? comparison >= 0
            : operation == QStringLiteral("<=") ? comparison <= 0 : false;
        return matched ? ProtocolCondition::Truth::True : ProtocolCondition::Truth::False;
    }

    const bool all = kind == QStringLiteral("all");
    bool sawUnknown = false;
    for (const QJsonValue& child : condition.value(QStringLiteral("children")).toArray()) {
        const ProtocolCondition::Truth value = evaluateNode(child.toObject(), rawResolver,
                                                             enumLabelResolver);
        if (all && value == ProtocolCondition::Truth::False)
            return ProtocolCondition::Truth::False;
        if (!all && value == ProtocolCondition::Truth::True)
            return ProtocolCondition::Truth::True;
        if (value == ProtocolCondition::Truth::Unknown) sawUnknown = true;
    }
    if (sawUnknown) return ProtocolCondition::Truth::Unknown;
    return all ? ProtocolCondition::Truth::True : ProtocolCondition::Truth::False;
}

QString summaryNode(const QJsonObject& condition)
{
    const QString kind = condition.value(QStringLiteral("kind")).toString();
    if (kind == QStringLiteral("criterion")) {
        return QStringLiteral("%1 %2 %3")
            .arg(condition.value(QStringLiteral("telemetryId")).toString(),
                 condition.value(QStringLiteral("operator")).toString(),
                 condition.value(QStringLiteral("value")).toString());
    }
    QStringList children;
    for (const QJsonValue& value : condition.value(QStringLiteral("children")).toArray()) {
        const QJsonObject child = value.toObject();
        const QString childSummary = summaryNode(child);
        children.append(child.value(QStringLiteral("kind")).toString() == QStringLiteral("criterion")
            ? childSummary : QStringLiteral("(%1)").arg(childSummary));
    }
    return children.join(kind == QStringLiteral("all")
        ? QStringLiteral(" AND ") : QStringLiteral(" OR "));
}

} // namespace

namespace {
bool impliesNode(const QJsonObject& left, const QJsonObject& right,
                 const ProtocolCondition::RawValueResolver& fieldKey)
{
    if (right.isEmpty()) return true;
    if (left.isEmpty()) return false;
    const QString leftKind = left.value(QStringLiteral("kind")).toString();
    const QString rightKind = right.value(QStringLiteral("kind")).toString();
    if (leftKind == QStringLiteral("criterion") && rightKind == leftKind) {
        const QString leftId = left.value(QStringLiteral("telemetryId")).toString();
        const QString rightId = right.value(QStringLiteral("telemetryId")).toString();
        const QString leftField = fieldKey ? fieldKey(leftId) : leftId;
        const QString rightField = fieldKey ? fieldKey(rightId) : rightId;
        bool sameValue = left.value(QStringLiteral("value")) == right.value(QStringLiteral("value"));
        if (!sameValue) {
            Decimal leftNumber;
            Decimal rightNumber;
            sameValue = parseDecimal(left.value(QStringLiteral("value")).toString(), &leftNumber)
                && parseDecimal(right.value(QStringLiteral("value")).toString(), &rightNumber)
                && compareDecimal(leftNumber, rightNumber) == 0;
        }
        return !leftField.isEmpty() && leftField == rightField
            && left.value(QStringLiteral("operator")) == right.value(QStringLiteral("operator"))
            && sameValue;
    }
    if (leftKind == QStringLiteral("any")) {
        for (const QJsonValue& child : left.value(QStringLiteral("children")).toArray())
            if (!impliesNode(child.toObject(), right, fieldKey)) return false;
        return true;
    }
    if (rightKind == QStringLiteral("all")) {
        for (const QJsonValue& child : right.value(QStringLiteral("children")).toArray())
            if (!impliesNode(left, child.toObject(), fieldKey)) return false;
        return true;
    }
    if (leftKind == QStringLiteral("all")) {
        for (const QJsonValue& child : left.value(QStringLiteral("children")).toArray())
            if (impliesNode(child.toObject(), right, fieldKey)) return true;
    }
    if (rightKind == QStringLiteral("any")) {
        for (const QJsonValue& child : right.value(QStringLiteral("children")).toArray())
            if (impliesNode(left, child.toObject(), fieldKey)) return true;
    }
    return false;
}
} // namespace

bool ProtocolCondition::implies(const QJsonObject& narrower, const QJsonObject& broader,
                               const RawValueResolver& fieldKey)
{
    QJsonObject left;
    QJsonObject right;
    return normalize(narrower, &left) && normalize(broader, &right)
        && impliesNode(left, right, fieldKey);
}

bool ProtocolCondition::normalize(const QJsonObject& condition, QJsonObject* normalized,
                                  QString* error)
{
    if (!normalized) return fail(error, QStringLiteral("Condition 输出参数为空。"));
    QJsonObject result;
    if (!normalizedNode(condition, &result, error, 0)) return false;
    *normalized = result;
    if (error) error->clear();
    return true;
}

QString ProtocolCondition::summary(const QJsonObject& condition)
{
    QJsonObject normalized;
    if (!normalize(condition, &normalized)) return QStringLiteral("条件无效");
    if (normalized.isEmpty())
        return QStringLiteral("无条件");
    return summaryNode(normalized);
}

ProtocolCondition::Truth ProtocolCondition::evaluate(const QJsonObject& condition,
                                                       const RawValueResolver& rawResolver,
                                                       const EnumLabelResolver& enumLabelResolver)
{
    QJsonObject normalized;
    if (!normalize(condition, &normalized) || normalized.isEmpty()) return Truth::Unknown;
    return evaluateNode(normalized, rawResolver, enumLabelResolver);
}

ProtocolCondition::Truth ProtocolCondition::evaluateNormalized(
    const QJsonObject& condition, const RawValueResolver& rawResolver,
    const EnumLabelResolver& enumLabelResolver)
{
    if (condition.isEmpty()) return Truth::Unknown;
    return evaluateNode(condition, rawResolver, enumLabelResolver);
}
