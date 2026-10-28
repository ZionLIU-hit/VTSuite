#pragma once

#include "io/LegacyProtocolXmlImporter.h"

namespace vtc {
// Converts supported BlockTemplateConfig packets into the existing VTC model.
// Unsupported packets are reported by source path, never partially encoded.
bool importBlockTemplateXml(const QString &path, LegacyProtocolXmlImportResult *result,
                            QString *error);
}
