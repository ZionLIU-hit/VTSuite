#pragma once

#include "TelemetryTypes.h"

#include <QHash>
#include <QSet>
#include <memory>
#include <functional>

class TelemetryStore;

class FormulaEngine
{
public:
    struct TestingValue {
        double value = 0.0;
        std::optional<quint64> exactInteger;
    };
    using TestingVariable = std::function<
        std::optional<TestingValue>(const QString& name, bool enumMembership)>;

    FormulaEngine();
    ~FormulaEngine();
    FormulaEngine(FormulaEngine&&) noexcept;
    FormulaEngine& operator=(FormulaEngine&&) noexcept;

    bool configure(const QVector<TelemetryDefinition>& definitions, QStringList* errors = nullptr);
    QVector<int> evaluateChanged(TelemetryStore* store, const QSet<int>& changedIndices,
                                 QStringList* errors = nullptr) const;
    // Actual affected, applicable formula evaluations. Includes failed/default/
    // KeepLast attempts; excludes preview/validation and unaffected formulas.
    quint64 evaluationCount() const { return evaluationCount_; }
    quint64 dependencyVisitCount() const { return dependencyVisitCount_; }
    void resetEvaluationCount() { evaluationCount_ = 0; dependencyVisitCount_ = 0; }
    bool evaluatePreview(const QString& expression, const QHash<QString, double>& variables,
                         double* result, QString* error) const;
    bool validateExpression(const QString& expression, const QSet<QString>& variables,
                            QString* error) const;
    static QStringList functionNames();
    static bool registerFunction(const QString& name,
                                 std::function<bool(const QVector<double>&, double*, QString*)> callback,
                                 QString* error = nullptr);
    static bool inspectTestingFormula(const QString& expression, QStringList* references,
                                      QStringList* enumReferences, QString* error,
                                      QJsonObject* compiledAst = nullptr);
    static bool evaluateTestingFormula(const QString& expression, bool partialLogic,
                                       const TestingVariable& variable,
                                       double* result, QString* error);

private:
    class Impl;
    std::unique_ptr<Impl> impl_;
    mutable quint64 evaluationCount_ = 0;
    mutable quint64 dependencyVisitCount_ = 0;
};
