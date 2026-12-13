#pragma once

#include "TestSpecificationModel.h"

class TestSpecificationJsonCodec
{
public:
    static bool loadFromFile(const QString& filePath, TestSpecification* specification,
                             QString* error);
    static bool parse(const QJsonObject& root, TestSpecification* specification,
                      QString* error);
    static QStringList expressionTelemetryIds(const QJsonObject& expression);
    static bool validateCriterionExpression(const QJsonObject& expression, QString* error);
};
