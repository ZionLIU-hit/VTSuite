#pragma once

#include <QJsonObject>
#include <QString>
#include <QStringList>

namespace LegacyConversion {
// Split only at top level: min(2,3),-1 has two operands.
QStringList coefficientArguments(const QString& source);

// Compile an imported sourceFunction/sourceCoefficient pair into a typed
// conversion. Success with a non-empty issue denotes an unresolved numeric
// code: its source text is retained but the field is disabled.
bool apply(QJsonObject* definition, QString* issue);
}
