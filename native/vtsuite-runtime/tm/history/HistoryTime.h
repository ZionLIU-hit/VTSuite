#pragma once
#include <QString>
#include <limits>
#include <optional>
namespace HistoryTime {
// Convert a decimal protocol value to integer ticks without a floating timestamp.
inline std::optional<qint64> ticks(QString value, qint64 scale) {
    if (scale <= 0 || value.isEmpty()) return {};
    bool negative=value.startsWith('-'); if (negative || value.startsWith('+')) value.remove(0,1);
    const int exponentAt=value.indexOf('e',0,Qt::CaseInsensitive);
    if(exponentAt>=0) {
        bool exponentOk=false;const int exponent=value.mid(exponentAt+1).toInt(&exponentOk);
        if(!exponentOk || exponent < -324 || exponent > 308) return {};
        QString mantissa=value.left(exponentAt);const int dot=mantissa.indexOf('.');
        int decimal=(dot<0?mantissa.size():dot)+exponent;mantissa.remove('.');
        if(decimal<=0) value="0."+QString(-decimal,'0')+mantissa;
        else if(decimal>=mantissa.size()) value=mantissa+QString(decimal-mantissa.size(),'0');
        else value=mantissa.left(decimal)+'.'+mantissa.mid(decimal);
    }
    auto parts=value.split('.'); if(parts.size()>2) return {};
    bool ok=false; const qulonglong whole=parts[0].toULongLong(&ok);
    const qulonglong max=qulonglong(std::numeric_limits<qint64>::max());
    if(!ok || whole>max/qulonglong(scale)) return {};
    qulonglong result=whole*qulonglong(scale);
    QString fraction=parts.value(1); qulonglong numerator=0, denominator=1;
    if(fraction.size()>9) fraction=fraction.left(9);
    for(QChar c:fraction) { if(!c.isDigit()) return {}; numerator=numerator*10+c.digitValue(); denominator*=10; }
    // Split the scale to avoid multiplying two large integers.
    const qulonglong extra=(qulonglong(scale)/denominator)*numerator
        +(qulonglong(scale)%denominator)*numerator/denominator;
    if(extra>max-result) return {}; result+=extra;
    return negative ? -qint64(result) : qint64(result);
}
inline qint64 second(qint64 ns) { const qint64 q=ns/1000000000LL; return (ns<0 && ns%1000000000LL) ? q-1 : q; }
}
