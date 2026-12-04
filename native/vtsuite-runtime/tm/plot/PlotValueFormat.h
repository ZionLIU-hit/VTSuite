#pragma once

#include <QDateTime>
#include <QString>
#include <QStringList>
#include <QSet>
#include <QVector>
#include <algorithm>
#include <charconv>
#include <cmath>
#include <system_error>

namespace VtmPlot::PlotValueFormat {

struct AxisNumberFormat {
    double divisor = 1.;
    QString suffix;
};

// Compact display only. Exact storage, query, and export values continue to
// use decimal()/the typed value text.
inline QString conciseNumber(double value, int significantDigits = 6)
{
    return std::isfinite(value)
        ? QString::number(value, 'g', qBound(1, significantDigits, 15))
        : QString{};
}

// Produces the shortest decimal that round-trips to the same binary64 value,
// then expands any exponent so chart labels never switch to scientific notation.
inline QString decimal(double value)
{
    if (!std::isfinite(value)) return {};

    char buffer[64]{};
    const auto converted = std::to_chars(buffer, buffer + sizeof(buffer), value,
                                         std::chars_format::general);
    if (converted.ec != std::errc{}) return {};

    QString text = QString::fromLatin1(buffer, int(converted.ptr - buffer));
    int exponentIndex = text.indexOf(QLatin1Char('e'));
    if (exponentIndex < 0) exponentIndex = text.indexOf(QLatin1Char('E'));
    if (exponentIndex < 0) return text;

    bool exponentOk = false;
    const int exponent = text.mid(exponentIndex + 1).toInt(&exponentOk);
    if (!exponentOk) return {};

    QString mantissa = text.left(exponentIndex);
    const bool negative = mantissa.startsWith(QLatin1Char('-'));
    if (negative || mantissa.startsWith(QLatin1Char('+'))) mantissa.remove(0, 1);
    const int decimalIndex = mantissa.indexOf(QLatin1Char('.'));
    int decimalPosition = decimalIndex < 0 ? mantissa.size() : decimalIndex;

    QString digits = mantissa;
    digits.remove(QLatin1Char('.'));
    decimalPosition += exponent;

    QString expanded;
    if (decimalPosition <= 0) {
        expanded = QStringLiteral("0.") + QString(-decimalPosition, QLatin1Char('0')) + digits;
    } else if (decimalPosition >= digits.size()) {
        expanded = digits + QString(decimalPosition - digits.size(), QLatin1Char('0'));
    } else {
        expanded = digits.left(decimalPosition) + QLatin1Char('.') + digits.mid(decimalPosition);
    }

    if (expanded.contains(QLatin1Char('.'))) {
        while (expanded.endsWith(QLatin1Char('0'))) expanded.chop(1);
        if (expanded.endsWith(QLatin1Char('.'))) expanded.chop(1);
    }
    if (negative) expanded.prepend(QLatin1Char('-'));
    return expanded;
}

// Pick one unit for the full axis range so neighboring ticks never switch
// between 万 and 亿 as the tick values change.
inline AxisNumberFormat axisNumberFormat(double minimum, double maximum)
{
    double magnitude = 0.;
    if (std::isfinite(minimum)) magnitude = std::max(magnitude, std::abs(minimum));
    if (std::isfinite(maximum)) magnitude = std::max(magnitude, std::abs(maximum));
    if (magnitude >= 1e8) return {1e8, QStringLiteral("亿")};
    if (magnitude >= 1e4) return {1e4, QStringLiteral("万")};
    return {};
}

// This only changes the tick label. Axis bounds and plotted values stay in
// their original units. decimal() keeps enough significant digits to
// distinguish nearby large values without using exponent notation.
inline QString axisNumber(double value, const AxisNumberFormat& format)
{
    if (!std::isfinite(value)) return {};
    if (value == 0.) return QStringLiteral("0");
    const double scaled = value / (format.divisor > 0. ? format.divisor : 1.);
    if (scaled == 0.) return decimal(value);
    const QString text = conciseNumber(scaled);
    return format.suffix.isEmpty() ? text : text + format.suffix;
}

inline QStringList axisNumbers(const QVector<double>& values, double minimum,
                               double maximum)
{
    const AxisNumberFormat format = axisNumberFormat(minimum, maximum);
    for (int precision = 5; precision <= 12; ++precision) {
        QStringList labels;
        QSet<QString> unique;
        labels.reserve(values.size());
        for (const double value : values) {
            if (!std::isfinite(value)) {
                labels.append(QString{});
                continue;
            }
            if (value == 0.) {
                labels.append(QStringLiteral("0"));
                unique.insert(QStringLiteral("0"));
                continue;
            }
            const double scaled = value / (format.divisor > 0. ? format.divisor : 1.);
            QString label = scaled == 0. ? decimal(value) : conciseNumber(scaled, precision);
            if (scaled == 0.) {
                // Preserve subnormal nonzero values when unit scaling
                // underflows instead of displaying them as zero.
            } else if (!format.suffix.isEmpty()) {
                label += format.suffix;
            }
            unique.insert(label);
            labels.append(label);
        }
        if (unique.size() == values.size() || precision == 12) return labels;
    }
    return {};
}

// Typed observation stores provide integer engineering values as exact decimal
// strings. Preserve those strings verbatim; values with a decimal point or an
// exponent are binary64 values and use the round-trip formatter above.
inline QString exactNumber(const QString& exactText, double fallback)
{
    const QString text = exactText.trimmed();
    if (!text.isEmpty()) {
        qsizetype index = (text.startsWith(QLatin1Char('-')) || text.startsWith(QLatin1Char('+'))) ? 1 : 0;
        bool integer = index < text.size();
        for (; integer && index < text.size(); ++index) {
            const ushort code = text.at(index).unicode();
            integer = code >= ushort('0') && code <= ushort('9');
        }
        if (integer) return text;

        bool ok = false;
        const double parsed = text.toDouble(&ok);
        if (ok && std::isfinite(parsed)) return decimal(parsed);
    }
    return decimal(fallback);
}

inline QString displayNumber(const QString& exactText, double fallback)
{
    const QString text = exactText.trimmed();
    if (!text.isEmpty()) {
        qsizetype index = (text.startsWith(QLatin1Char('-')) || text.startsWith(QLatin1Char('+'))) ? 1 : 0;
        bool integer = index < text.size();
        for (; integer && index < text.size(); ++index) {
            const ushort code = text.at(index).unicode();
            integer = code >= ushort('0') && code <= ushort('9');
        }
        if (integer) return text;
        bool ok = false;
        const double parsed = text.toDouble(&ok);
        if (ok && std::isfinite(parsed)) return conciseNumber(parsed);
    }
    return conciseNumber(fallback);
}

inline QString invalidValue(const QString& quality, const QString& rawText = {})
{
    QString result = QStringLiteral("无效");
    const QString detail = quality.trimmed();
    if (!detail.isEmpty() && detail != QStringLiteral("有效")
        && detail.compare(QStringLiteral("VALID"),Qt::CaseInsensitive)!=0)
        result += QStringLiteral("（%1）").arg(detail);
    const QString raw = rawText.trimmed();
    if (!raw.isEmpty()) result += QStringLiteral(" · 原码 %1").arg(raw);
    return result;
}

// Keep raw, engineering and enum representations visibly distinct. An enum
// name is paired with its source code; an invalid observation never displays
// the numeric default held by the plotting sample.
inline QString observationValue(bool valid, bool rawMode, const QString& rawText,
                                const QString& engineeringText, double engineeringValue,
                                const QString& enumText, const QString& quality)
{
    const QString raw = rawText.trimmed();
    const QString state = enumText.simplified();
    if (!valid) return invalidValue(quality, raw);
    if (!state.isEmpty()) {
        const QString code=raw.isEmpty()?exactNumber(engineeringText,engineeringValue):raw;
        return code.isEmpty()?state:code+QStringLiteral("（%1）").arg(state);
    }
    if (rawMode&&!raw.isEmpty()) return raw;
    return displayNumber(engineeringText, engineeringValue);
}

inline QString denseStateActivityText(quint64 transitions,const QString& minimum,const QString& maximum)
{
    QString range=minimum;
    if(!maximum.isEmpty()&&maximum!=minimum)range+=QStringLiteral("–")+maximum;
    return QStringLiteral("密集状态活动摘要：%1次变化，状态码范围 %2").arg(transitions).arg(range);
}

inline QString timeText(qint64 nanoseconds, const QString& basis, bool compact = false)
{
    const qint64 seconds = nanoseconds / 1000000000LL
        - (nanoseconds < 0 && nanoseconds % 1000000000LL ? 1 : 0);
    if (basis == QStringLiteral("production")) {
        const quint64 absolute = nanoseconds < 0
            ? quint64(-(nanoseconds + 1)) + 1 : quint64(nanoseconds);
        QString fraction = QString::number(absolute % 1000000000ULL).rightJustified(9, QLatin1Char('0'));
        while (fraction.size() > 3 && fraction.endsWith(QLatin1Char('0'))) fraction.chop(1);
        return (nanoseconds < 0 ? QStringLiteral("-") : QString{})
            + QString::number(absolute / 1000000000ULL) + QLatin1Char('.') + fraction
            + QStringLiteral(" s");
    }

    const QDateTime dateTime = QDateTime::fromSecsSinceEpoch(seconds);
    if (compact) return dateTime.toString(QStringLiteral("HH:mm:ss"));

    qint64 remainder = nanoseconds % 1000000000LL;
    if (remainder < 0) remainder += 1000000000LL;
    QString fraction = QString::number(remainder).rightJustified(9, QLatin1Char('0'));
    while (fraction.size() > 3 && fraction.endsWith(QLatin1Char('0'))) fraction.chop(1);
    return dateTime.toString(QStringLiteral("yyyy-MM-dd HH:mm:ss")) + QLatin1Char('.') + fraction;
}

// Short, ordinary-interface representation of an exact nanosecond timestamp.
// This only truncates the displayed fraction to milliseconds; callers keep
// the original nanosecond value for ordering, identity, details and export.
inline QString displayTimeNs(qint64 nanoseconds, const QString& basis)
{
    if (basis == QStringLiteral("production")) {
        const quint64 absolute = nanoseconds < 0
            ? quint64(-(nanoseconds + 1)) + 1 : quint64(nanoseconds);
        return (nanoseconds < 0 ? QStringLiteral("-") : QString{})
            + QString::number(absolute / 1000000000ULL) + QLatin1Char('.')
            + QString::number((absolute % 1000000000ULL) / 1000000ULL)
                .rightJustified(3, QLatin1Char('0'))
            + QStringLiteral(" s");
    }

    qint64 seconds = nanoseconds / 1000000000LL;
    qint64 remainder = nanoseconds % 1000000000LL;
    if (remainder < 0) {
        --seconds;
        remainder += 1000000000LL;
    }
    return QDateTime::fromSecsSinceEpoch(seconds).toString(QStringLiteral("yyyy-MM-dd HH:mm:ss"))
        + QLatin1Char('.')
        + QString::number(remainder / 1000000LL).rightJustified(3, QLatin1Char('0'));
}

} // namespace VtmPlot::PlotValueFormat
