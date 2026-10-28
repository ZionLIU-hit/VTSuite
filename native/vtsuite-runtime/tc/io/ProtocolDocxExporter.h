#pragma once

#include "core/CommandCore.h"

namespace vtc {

class ProtocolDocxExporter final {
public:
    static bool exportCatalog(const QList<CommandDefinition> &commands,
                              const QString &outputPath,
                              QString *error = nullptr);
};

} // namespace vtc
