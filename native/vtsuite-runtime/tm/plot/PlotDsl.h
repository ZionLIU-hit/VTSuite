#pragma once
#include "PlotSpec.h"
#include <QSet>
#include <optional>
namespace VtmPlot {
struct DslEnvironment {QSet<QString> telemetryIds;QHash<QString,QStringList> groups;};
struct DslError {int line=1,column=1;QString command,reason;QString message()const{return QStringLiteral("第 %1 行 %2：%3").arg(line).arg(command,reason);}};
struct DslResult {std::optional<PlotSpec> spec;std::optional<DslError> error;};
DslResult compileDsl(const QString&,const DslEnvironment&);
QString equivalentDsl(const PlotSpec&);
}
