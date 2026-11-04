#pragma once

#include "MonitoringProfile.h"

#include <QJsonObject>

class MonitoringProfileCodec
{
public:
    static QJsonObject toJsonObject(const MonitoringProfile& profile);
    static bool fromJsonObject(const QJsonObject& object, MonitoringProfile* profile,
                               QString* error = nullptr);
    static bool validate(const MonitoringProfile& profile, QString* error = nullptr,
                         QString* invalidRuleId = nullptr);
};
