#pragma once

#include "core/CommandCore.h"

namespace vtc {

struct LegacyProtocolXmlImportResult {
    QList<CommandDefinition> commands;
    QStringList warnings;
};

bool importLegacyProtocolXml(const QString &path, LegacyProtocolXmlImportResult *result,
                             QString *error = nullptr);

}
