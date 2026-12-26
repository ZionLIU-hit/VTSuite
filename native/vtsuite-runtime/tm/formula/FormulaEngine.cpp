#include "FormulaEngine.h"

#include "TelemetryStore.h"
#include "core/TelemetryRawComparison.h"

#include <QtMath>
#include <QCache>
#include <QPointF>
#include <QRegularExpression>
#include <algorithm>
#include <cmath>
#include <functional>
#include <queue>
#include <limits>

namespace {
using RegisteredCallback = std::function<bool(const QVector<double>&, double*, QString*)>;
QHash<QString, RegisteredCallback>& registeredFunctions()
{
    static QHash<QString, RegisteredCallback> functions;
    return functions;
}
struct Node
{
    enum class Kind { Number, Variable, Unary, Binary, Function } kind = Kind::Number;
    double number = 0.0;
    QString text;
    QVector<std::shared_ptr<Node>> children;
    std::optional<quint64> exactInteger;
};

class Parser
{
public:
    explicit Parser(QString expression, bool testing = false)
        : expression_(std::move(expression)), testing_(testing) {}

    std::shared_ptr<Node> parse(QString* error)
    {
        next();
        auto result = parseOr(error);
        if (result && token_.kind != Token::End) fail(error, QStringLiteral("公式末尾存在多余内容：%1").arg(token_.text));
        return error && !error->isEmpty() ? nullptr : result;
    }

private:
    struct Token {
        enum Kind { End, Number, Identifier, Operator, LeftParen, RightParen, Comma } kind = End;
        QString text;
        double number = 0.0;
    };

    static void fail(QString* error, const QString& message) { if (error && error->isEmpty()) *error = message; }

    void next()
    {
        while (position_ < expression_.size() && expression_.at(position_).isSpace()) ++position_;
        if (position_ >= expression_.size()) { token_ = {}; return; }
        if (testing_ && ++tokenCount_ > 256) {
            token_ = {Token::Operator, QStringLiteral("公式过长"), 0.0};
            position_ = expression_.size();
            return;
        }
        const QChar ch = expression_.at(position_);
        const QChar quote(0x60);
        if (testing_ && ch == quote) {
            const int start = position_++;
            const qsizetype end = expression_.indexOf(quote, position_);
            if (end < 0) {
                token_ = {Token::Operator, QStringLiteral("遥测引用缺少右引号"), 0.0};
                position_ = expression_.size();
                return;
            }
            position_ = static_cast<int>(end) + 1;
            consumeTestingReferenceSuffix();
            token_ = {Token::Identifier, expression_.mid(start, position_ - start), 0.0};
            return;
        }
        if (testing_ && (expression_.mid(position_, 2).compare(
                QStringLiteral("0x"), Qt::CaseInsensitive) == 0)) {
            const int start = position_;
            position_ += 2;
            while (position_ < expression_.size() && expression_.at(position_).isLetterOrNumber())
                ++position_;
            const QString text = expression_.mid(start, position_ - start);
            quint64 raw = 0;
            token_ = parseTelemetryRawLiteral(text, &raw)
                ? Token{Token::Number, text, static_cast<double>(raw)}
                : Token{Token::Operator, text, 0.0};
            return;
        }
        if (ch.isDigit() || ch == QLatin1Char('.')) {
            const int start = position_++;
            while (position_ < expression_.size()) {
                const QChar current = expression_.at(position_);
                if (!current.isDigit() && current != QLatin1Char('.')
                    && current != QLatin1Char('e') && current != QLatin1Char('E')
                    && current != QLatin1Char('+') && current != QLatin1Char('-')) break;
                if ((current == QLatin1Char('+') || current == QLatin1Char('-'))
                    && expression_.at(position_ - 1).toLower() != QLatin1Char('e')) break;
                ++position_;
            }
            token_.kind = Token::Number;
            token_.text = expression_.mid(start, position_ - start);
            bool ok = false;
            token_.number = token_.text.toDouble(&ok);
            if (!ok) token_.kind = Token::Operator;
            return;
        }
        if (ch.isLetter() || ch == QLatin1Char('_')) {
            const int start = position_++;
            while (position_ < expression_.size()) {
                const QChar current = expression_.at(position_);
                if (!current.isLetterOrNumber() && current != QLatin1Char('_')
                    && current != QLatin1Char('.')) break;
                ++position_;
            }
            if (testing_) consumeTestingReferenceSuffix();
            token_ = {Token::Identifier, expression_.mid(start, position_ - start), 0.0};
            return;
        }
        ++position_;
        if (ch == QLatin1Char('(')) token_ = {Token::LeftParen, QString(ch), 0.0};
        else if (ch == QLatin1Char(')')) token_ = {Token::RightParen, QString(ch), 0.0};
        else if (ch == QLatin1Char(',')) token_ = {Token::Comma, QString(ch), 0.0};
        else {
            QString op(ch);
            if (position_ < expression_.size()) {
                const QString pair = op + expression_.at(position_);
                if (pair == QStringLiteral("==") || pair == QStringLiteral("!=")
                    || pair == QStringLiteral(">=") || pair == QStringLiteral("<=")
                    || (testing_ && (pair == QStringLiteral("&&") || pair == QStringLiteral("||")))) {
                    op = pair;
                    ++position_;
                }
            }
            token_ = {Token::Operator, op, 0.0};
        }
    }

    void consumeTestingReferenceSuffix()
    {
        if (position_ < expression_.size() && expression_.at(position_) == QLatin1Char('[')) {
            const int start = position_++;
            while (position_ < expression_.size() && expression_.at(position_).isDigit())
                ++position_;
            if (position_ >= expression_.size() || expression_.at(position_) != QLatin1Char(']')) {
                position_ = start;
                return;
            }
            ++position_;
        }
        if (position_ < expression_.size() && expression_.at(position_) == QLatin1Char('.')) {
            ++position_;
            while (position_ < expression_.size() && expression_.at(position_).isLetterOrNumber())
                ++position_;
        }
    }

    bool accept(const QString& text) { if (token_.text.compare(text, Qt::CaseInsensitive) != 0) return false; next(); return true; }
    std::shared_ptr<Node> binary(std::shared_ptr<Node> left, const QString& op,
                                 std::shared_ptr<Node> right)
    {
        auto node = std::make_shared<Node>();
        node->kind = Node::Kind::Binary; node->text = op; node->children = {left, right};
        return node;
    }
    std::shared_ptr<Node> parseOr(QString* error) {
        auto left = parseAnd(error);
        while (left && (accept(QStringLiteral("OR")) || accept(QStringLiteral("||"))
                        || (testing_ && accept(QStringLiteral("或")))))
            left = binary(left, QStringLiteral("OR"), parseAnd(error));
        return left;
    }
    std::shared_ptr<Node> parseAnd(QString* error) {
        auto left = parseEquality(error);
        while (left && (accept(QStringLiteral("AND")) || accept(QStringLiteral("&&"))
                        || (testing_ && accept(QStringLiteral("与")))))
            left = binary(left, QStringLiteral("AND"), parseEquality(error));
        return left;
    }
    std::shared_ptr<Node> parseEquality(QString* error) {
        auto left = parseRelational(error);
        while (left && (token_.text == QStringLiteral("==") || token_.text == QStringLiteral("!=")
                        || (testing_ && token_.text == QStringLiteral("=")))) {
            const QString op = token_.text == QStringLiteral("=") ? QStringLiteral("==") : token_.text;
            next();
            left = binary(left, op, parseRelational(error));
        }
        return left;
    }
    std::shared_ptr<Node> parseRelational(QString* error) {
        auto left = parseAdd(error); while (left && (token_.text == QStringLiteral(">") || token_.text == QStringLiteral(">=") || token_.text == QStringLiteral("<") || token_.text == QStringLiteral("<="))) { const QString op = token_.text; next(); left = binary(left, op, parseAdd(error)); } return left;
    }
    std::shared_ptr<Node> parseAdd(QString* error) {
        auto left = parseMultiply(error); while (left && (token_.text == QStringLiteral("+") || token_.text == QStringLiteral("-"))) { const QString op = token_.text; next(); left = binary(left, op, parseMultiply(error)); } return left;
    }
    std::shared_ptr<Node> parseMultiply(QString* error) {
        auto left = parsePower(error); while (left && (token_.text == QStringLiteral("*") || token_.text == QStringLiteral("/") || token_.text == QStringLiteral("%"))) { const QString op = token_.text; next(); left = binary(left, op, parsePower(error)); } return left;
    }
    std::shared_ptr<Node> parsePower(QString* error) {
        auto left = parseUnary(error); if (left && accept(QStringLiteral("^"))) left = binary(left, QStringLiteral("^"), parsePower(error)); return left;
    }
    std::shared_ptr<Node> parseUnary(QString* error) {
        if (token_.text == QStringLiteral("-")
            || (testing_ && (token_.text == QStringLiteral("!") || token_.text == QStringLiteral("非")))
            || token_.text.compare(QStringLiteral("NOT"), Qt::CaseInsensitive) == 0) {
            const QString op = token_.text == QStringLiteral("非") ? QStringLiteral("NOT") : token_.text.toUpper();
            next(); auto node = std::make_shared<Node>(); node->kind = Node::Kind::Unary; node->text = op; node->children = {parseUnary(error)}; return node;
        }
        return parsePrimary(error);
    }
    std::shared_ptr<Node> parsePrimary(QString* error)
    {
        if (token_.kind == Token::Number) {
            auto node = std::make_shared<Node>();
            node->number = token_.number;
            quint64 exact = 0;
            if (testing_ && parseTelemetryRawLiteral(token_.text, &exact)) node->exactInteger = exact;
            next();
            return node;
        }
        if (token_.kind == Token::Identifier) {
            const QString name = token_.text; next();
            if (token_.kind != Token::LeftParen) {
                if (testing_ && (name.compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0
                                 || name.compare(QStringLiteral("false"), Qt::CaseInsensitive) == 0)) {
                    auto node = std::make_shared<Node>();
                    node->kind = Node::Kind::Number;
                    node->number = name.compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0 ? 1.0 : 0.0;
                    return node;
                }
                auto node = std::make_shared<Node>(); node->kind = Node::Kind::Variable; node->text = name; return node;
            }
            next(); auto node = std::make_shared<Node>(); node->kind = Node::Kind::Function; node->text = name.toLower();
            if (token_.kind != Token::RightParen) {
                do { node->children.append(parseOr(error)); } while (accept(QStringLiteral(",")));
            }
            if (token_.kind != Token::RightParen) { fail(error, QStringLiteral("函数 %1 缺少右括号。").arg(name)); return {}; }
            next(); return node;
        }
        if (token_.kind == Token::LeftParen) { next(); auto value = parseOr(error); if (token_.kind != Token::RightParen) { fail(error, QStringLiteral("公式缺少右括号。")); return {}; } next(); return value; }
        fail(error, QStringLiteral("公式中存在无效标记：%1").arg(token_.text)); return {};
    }

    QString expression_;
    int position_ = 0;
    Token token_;
    bool testing_ = false;
    int tokenCount_ = 0;
};

void collectVariables(const std::shared_ptr<Node>& node, QSet<QString>* variables)
{
    if (!node) return;
    if (node->kind == Node::Kind::Variable) variables->insert(node->text);
    for (const auto& child : node->children) collectVariables(child, variables);
}

bool validateFunctions(const std::shared_ptr<Node>& node, QString* error,
                       QSet<QString>* enumReferences = nullptr)
{
    if (!node) return false;
    if (node->kind == Node::Kind::Function) {
        if (enumReferences && node->text == QStringLiteral("inenum")) {
            if (node->children.size() != 1
                || !node->children.first()
                || node->children.first()->kind != Node::Kind::Variable) {
                if (error) *error = QStringLiteral("INENUM 必须引用一项遥测。");
                return false;
            }
            enumReferences->insert(node->children.first()->text);
            return true;
        }
        static const QHash<QString, int> fixedArity{
            {QStringLiteral("abs"), 1}, {QStringLiteral("sqrt"), 1},
            {QStringLiteral("pow"), 2}, {QStringLiteral("round"), 1},
            {QStringLiteral("floor"), 1}, {QStringLiteral("ceil"), 1},
            {QStringLiteral("sin"), 1}, {QStringLiteral("cos"), 1},
            {QStringLiteral("tan"), 1}, {QStringLiteral("asin"), 1},
            {QStringLiteral("acos"), 1}, {QStringLiteral("atan"), 1},
            {QStringLiteral("atan2"), 2}, {QStringLiteral("exp"), 1},
            {QStringLiteral("log"), 1}, {QStringLiteral("log10"), 1},
            {QStringLiteral("signed_bits"), 2},
            {QStringLiteral("apply_sign"), 2},
            {QStringLiteral("ifelse"), 3}};
        const auto fixed = fixedArity.constFind(node->text);
        if (fixed != fixedArity.cend() && node->children.size() != fixed.value()) {
            if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER: %1").arg(node->text);
            return false;
        }
        if ((node->text == QStringLiteral("min") || node->text == QStringLiteral("max"))
            && node->children.isEmpty()) {
            if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER: %1").arg(node->text);
            return false;
        }
        if (fixed == fixedArity.cend() && node->text != QStringLiteral("min")
            && node->text != QStringLiteral("max")
            && (enumReferences || !registeredFunctions().contains(node->text))) {
            if (error) *error = QStringLiteral("FORMULA_UNKNOWN_FUNCTION: %1").arg(node->text);
            return false;
        }
    }
    for (const auto& child : node->children)
        if (!validateFunctions(child, error, enumReferences)) return false;
    return true;
}

bool numericParameter(const QVariantMap& parameters, const QString& name)
{
    const auto iterator = parameters.constFind(name);
    if (iterator == parameters.cend()) return false;
    bool ok = false;
    iterator.value().toDouble(&ok);
    return ok;
}

bool applyOperation(const Node& operation, const QVector<double>& values,
                    double* result, QString* error);

bool evaluateNode(const std::shared_ptr<Node>& node,
                  const std::function<bool(const QString&, double*)>& variable,
                  double* result, QString* error)
{
    if (!node) return false;
    if (node->kind == Node::Kind::Number) { *result = node->number; return true; }
    if (node->kind == Node::Kind::Variable) {
        if (!variable(node->text, result)) { if (error) *error = QStringLiteral("FORMULA_DEPENDENCY_MISSING: %1").arg(node->text); return false; }
        return true;
    }
    if (node->kind == Node::Kind::Function && node->text == QStringLiteral("ifelse")) {
        if (node->children.size() != 3) {
            if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER: ifelse");
            return false;
        }
        double condition = 0.0;
        if (!evaluateNode(node->children[0], variable, &condition, error)) return false;
        if (!std::isfinite(condition)) {
            if (error) *error = std::isnan(condition) ? QStringLiteral("FORMULA_RESULT_NAN")
                                                     : QStringLiteral("FORMULA_RESULT_INFINITY");
            return false;
        }
        // XML FuncIfelse must not evaluate a division in an inactive arm.
        if (!evaluateNode(node->children[condition != 0.0 ? 1 : 2], variable, result, error)) return false;
        if (!std::isfinite(*result)) {
            if (error) *error = std::isnan(*result) ? QStringLiteral("FORMULA_RESULT_NAN")
                                                   : QStringLiteral("FORMULA_RESULT_INFINITY");
            return false;
        }
        return true;
    }
    QVector<double> values;
    for (const auto& child : node->children) {
        double value = 0.0;
        if (!evaluateNode(child, variable, &value, error)) return false;
        values.append(value);
    }
    return applyOperation(*node, values, result, error);
}

bool applyOperation(const Node& operation, const QVector<double>& values,
                    double* result, QString* error)
{
    if (operation.kind == Node::Kind::Unary) *result = operation.text == QStringLiteral("-") ? -values[0] : (values[0] == 0.0 ? 1.0 : 0.0);
    else if (operation.kind == Node::Kind::Binary) {
        const double a = values[0], b = values[1]; const QString& op = operation.text;
        if (op == QStringLiteral("+")) *result = a + b; else if (op == QStringLiteral("-")) *result = a - b;
        else if (op == QStringLiteral("*")) *result = a * b;
        else if (op == QStringLiteral("/") || op == QStringLiteral("%")) {
            if (b == 0.0) { if (error) *error = QStringLiteral("FORMULA_DIVIDE_BY_ZERO"); return false; }
            *result = op == QStringLiteral("/") ? a / b : std::fmod(a, b);
        } else if (op == QStringLiteral("^")) *result = std::pow(a, b);
        else if (op == QStringLiteral("==")) *result = a == b; else if (op == QStringLiteral("!=")) *result = a != b;
        else if (op == QStringLiteral(">")) *result = a > b; else if (op == QStringLiteral(">=")) *result = a >= b;
        else if (op == QStringLiteral("<")) *result = a < b; else if (op == QStringLiteral("<=")) *result = a <= b;
        else if (op == QStringLiteral("AND")) *result = a != 0.0 && b != 0.0;
        else if (op == QStringLiteral("OR")) *result = a != 0.0 || b != 0.0;
        else return false;
    } else {
        const QString& fn = operation.text;
        auto arity = [&](int count) { if (values.size() == count) return true; if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER: %1").arg(fn); return false; };
        if (fn == QStringLiteral("abs") && arity(1)) *result = std::abs(values[0]);
        else if (fn == QStringLiteral("sqrt") && arity(1)) { if (values[0] < 0) { if (error) *error = QStringLiteral("FORMULA_DOMAIN_ERROR"); return false; } *result = std::sqrt(values[0]); }
        else if (fn == QStringLiteral("pow") && arity(2)) *result = std::pow(values[0], values[1]);
        else if (fn == QStringLiteral("round") && arity(1)) *result = std::round(values[0]);
        else if (fn == QStringLiteral("floor") && arity(1)) *result = std::floor(values[0]);
        else if (fn == QStringLiteral("ceil") && arity(1)) *result = std::ceil(values[0]);
        else if (fn == QStringLiteral("sin") && arity(1)) *result = std::sin(values[0]);
        else if (fn == QStringLiteral("cos") && arity(1)) *result = std::cos(values[0]);
        else if (fn == QStringLiteral("tan") && arity(1)) *result = std::tan(values[0]);
        else if (fn == QStringLiteral("asin") && arity(1)) *result = std::asin(values[0]);
        else if (fn == QStringLiteral("acos") && arity(1)) *result = std::acos(values[0]);
        else if (fn == QStringLiteral("atan") && arity(1)) *result = std::atan(values[0]);
        else if (fn == QStringLiteral("atan2") && arity(2)) *result = std::atan2(values[0], values[1]);
        else if (fn == QStringLiteral("exp") && arity(1)) *result = std::exp(values[0]);
        else if (fn == QStringLiteral("log") && arity(1)) { if (values[0] <= 0) { if (error) *error = QStringLiteral("FORMULA_DOMAIN_ERROR"); return false; } *result = std::log(values[0]); }
        else if (fn == QStringLiteral("log10") && arity(1)) { if (values[0] <= 0) { if (error) *error = QStringLiteral("FORMULA_DOMAIN_ERROR"); return false; } *result = std::log10(values[0]); }
        else if (fn == QStringLiteral("signed_bits") && arity(2)) {
            const double rounded = std::round(values[1]);
            if (!(rounded >= 1.0 && rounded <= 64.0) || std::abs(values[1] - rounded) > 1e-9) {
                if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER: signed_bits");
                return false;
            }
            const int width = static_cast<int>(rounded);
            const double modulus = std::ldexp(1.0, width);
            const double signThreshold = std::ldexp(1.0, width - 1);
            double normalized = std::fmod(values[0], modulus);
            if (normalized < 0.0) normalized += modulus;
            *result = normalized >= signThreshold ? normalized - modulus : normalized;
        }
        else if (fn == QStringLiteral("apply_sign") && arity(2))
            *result = values[1] == 0.0 ? values[0] : -values[0];
        else if (fn == QStringLiteral("min") && !values.isEmpty()) *result = *std::min_element(values.cbegin(), values.cend());
        else if (fn == QStringLiteral("max") && !values.isEmpty()) *result = *std::max_element(values.cbegin(), values.cend());
        else if (registeredFunctions().contains(fn)) {
            if (!registeredFunctions().value(fn)(values, result, error)) return false;
        } else { if (error && error->isEmpty()) *error = QStringLiteral("FORMULA_UNKNOWN_FUNCTION: %1").arg(fn); return false; }
    }
    if (std::isnan(*result)) { if (error) *error = QStringLiteral("FORMULA_RESULT_NAN"); return false; }
    if (!std::isfinite(*result)) { if (error) *error = QStringLiteral("FORMULA_RESULT_INFINITY"); return false; }
    return true;
}

struct CompiledTestingFormula {
    std::shared_ptr<Node> ast;
    QStringList dependencies;
    QStringList enumDependencies;
};

const CompiledTestingFormula* compileTestingFormula(const QString& expression, QString* error)
{
    thread_local QCache<QString, CompiledTestingFormula> cache(256);
    if (error) error->clear();
    if (const auto* cached = cache.object(expression)) return cached;
    if (expression.size() > 4096) {
        if (error) *error = QStringLiteral("公式过长。");
        return nullptr;
    }

    QString parseError;
    auto ast = Parser(expression, true).parse(&parseError);
    QSet<QString> enums;
    if (!ast || !validateFunctions(ast, &parseError, &enums)) {
        if (error) *error = parseError;
        return nullptr;
    }
    QSet<QString> references;
    collectVariables(ast, &references);
    auto* compiled = new CompiledTestingFormula{
        std::move(ast), references.values(), enums.values()};
    compiled->dependencies.sort();
    compiled->enumDependencies.sort();
    cache.insert(expression, compiled);
    return compiled;
}

QJsonObject testingAstJson(const Node& node)
{
    switch (node.kind) {
    case Node::Kind::Number: {
        QJsonObject number{{"kind", "number"}, {"value", node.number}};
        if (node.exactInteger) number.insert("exact_integer", QString::number(*node.exactInteger));
        return number;
    }
    case Node::Kind::Variable:
        return {{"kind", "reference"}, {"name", node.text}};
    case Node::Kind::Unary:
    case Node::Kind::Binary:
    case Node::Kind::Function: {
        QJsonArray operands;
        for (const auto& child : node.children) operands.append(testingAstJson(*child));
        return {{"kind", node.kind == Node::Kind::Function ? "function" : "operator"},
                {"name", node.text}, {"operands", operands}};
    }
    }
    return {};
}

int compareUnsignedWithDouble(quint64 left, double right)
{
    if (right < 0.0) return 1;
    if (right >= std::ldexp(1.0, 64)) return -1;
    const auto integral = static_cast<quint64>(right);
    if (left != integral) return left < integral ? -1 : 1;
    return right == static_cast<double>(integral) ? 0 : -1;
}

int compareTestingValues(const FormulaEngine::TestingValue& left,
                         const FormulaEngine::TestingValue& right)
{
    if (left.exactInteger && right.exactInteger) {
        if (*left.exactInteger == *right.exactInteger) return 0;
        return *left.exactInteger < *right.exactInteger ? -1 : 1;
    }
    if (left.exactInteger) return compareUnsignedWithDouble(*left.exactInteger, right.value);
    if (right.exactInteger) return -compareUnsignedWithDouble(*right.exactInteger, left.value);
    if (left.value == right.value) return 0;
    return left.value < right.value ? -1 : 1;
}

using TestingValue = FormulaEngine::TestingValue;
using TestingVariable = FormulaEngine::TestingVariable;

std::optional<TestingValue> evaluateTestingNode(const Node& node, bool partialLogic,
                                                const TestingVariable& variable, QString* error)
{
    if (node.kind == Node::Kind::Number) return TestingValue{node.number, node.exactInteger};
    if (node.kind == Node::Kind::Variable) return variable(node.text, false);
    if (node.kind == Node::Kind::Function && node.text == QStringLiteral("inenum"))
        return variable(node.children.first()->text, true);

    const auto evaluateChild = [&](qsizetype index, QString* childError) {
        return evaluateTestingNode(*node.children.at(index), partialLogic, variable, childError);
    };
    if (node.kind == Node::Kind::Function && node.text == QStringLiteral("ifelse")) {
        const auto condition = evaluateChild(0, error);
        if (!condition) return {};
        return evaluateChild(condition->value != 0.0 ? 1 : 2, error);
    }
    if (node.kind == Node::Kind::Binary
        && (node.text == QStringLiteral("AND") || node.text == QStringLiteral("OR"))) {
        const bool decisive = node.text == QStringLiteral("OR");
        QString leftError;
        const auto left = evaluateChild(0, &leftError);
        if (partialLogic && left && (left->value != 0.0) == decisive)
            return TestingValue{decisive ? 1.0 : 0.0, {}};
        const auto right = evaluateChild(1, error);
        if (partialLogic && right && (right->value != 0.0) == decisive)
            return TestingValue{decisive ? 1.0 : 0.0, {}};
        if (!left || !right) {
            if (error && error->isEmpty()) *error = leftError;
            return {};
        }
        const bool matched = decisive ? left->value != 0.0 || right->value != 0.0
                                      : left->value != 0.0 && right->value != 0.0;
        return TestingValue{matched ? 1.0 : 0.0, {}};
    }

    QVector<TestingValue> operands;
    QVector<double> values;
    for (qsizetype i = 0; i < node.children.size(); ++i) {
        const auto operand = evaluateChild(i, error);
        if (!operand) return {};
        operands.append(*operand);
        values.append(operand->value);
    }
    if (node.kind == Node::Kind::Binary) {
        const auto& op = node.text;
        if (op == QStringLiteral("==") || op == QStringLiteral("!=")
            || op == QStringLiteral(">") || op == QStringLiteral(">=")
            || op == QStringLiteral("<") || op == QStringLiteral("<=")) {
            const int order = compareTestingValues(operands.at(0), operands.at(1));
            const bool matched = op == QStringLiteral("==") ? order == 0
                : op == QStringLiteral("!=") ? order != 0
                : op == QStringLiteral(">") ? order > 0
                : op == QStringLiteral(">=") ? order >= 0
                : op == QStringLiteral("<") ? order < 0 : order <= 0;
            return TestingValue{matched ? 1.0 : 0.0, {}};
        }
    }
    double computed = 0.0;
    if (!applyOperation(node, values, &computed, error)) return {};
    return TestingValue{computed, {}};
}
}

class FormulaEngine::Impl
{
public:
    struct Compiled {
        int index = -1;
        FormulaDefinition formula;
        std::shared_ptr<Node> ast;
        QVector<int> dependencies;
    };
    QVector<Compiled> formulas;
    QVector<int> order;
    QHash<int, QVector<int>> dependents;
    QVector<int> position;
};

FormulaEngine::FormulaEngine() : impl_(std::make_unique<Impl>()) {}
FormulaEngine::~FormulaEngine() = default;
FormulaEngine::FormulaEngine(FormulaEngine&&) noexcept = default;
FormulaEngine& FormulaEngine::operator=(FormulaEngine&&) noexcept = default;

QStringList FormulaEngine::functionNames()
{
    QStringList names{QStringLiteral("abs"), QStringLiteral("sqrt"), QStringLiteral("pow"),
        QStringLiteral("min"), QStringLiteral("max"), QStringLiteral("round"),
        QStringLiteral("floor"), QStringLiteral("ceil"), QStringLiteral("sin"),
        QStringLiteral("cos"), QStringLiteral("tan"), QStringLiteral("asin"),
        QStringLiteral("acos"), QStringLiteral("atan"), QStringLiteral("atan2"),
        QStringLiteral("exp"), QStringLiteral("log"), QStringLiteral("log10"),
        QStringLiteral("signed_bits"), QStringLiteral("apply_sign"), QStringLiteral("ifelse")};
    names.append(registeredFunctions().keys());
    names.sort(Qt::CaseInsensitive);
    return names;
}

bool FormulaEngine::registerFunction(
    const QString& name,
    std::function<bool(const QVector<double>&, double*, QString*)> callback,
    QString* error)
{
    const QString normalized = name.trimmed().toLower();
    static const QRegularExpression validName(QStringLiteral("^[A-Za-z_][A-Za-z0-9_]*$"));
    if (!validName.match(normalized).hasMatch() || !callback) {
        if (error) *error = QStringLiteral("FORMULA_INVALID_PARAMETER");
        return false;
    }
    registeredFunctions().insert(normalized, std::move(callback));
    if (error) error->clear();
    return true;
}

bool FormulaEngine::validateExpression(const QString& expression, const QSet<QString>& variables, QString* error) const
{
    if (error) error->clear();
    Parser parser(expression);
    auto ast = parser.parse(error);
    if (!ast) return false;
    if (!validateFunctions(ast, error)) return false;
    QSet<QString> used; collectVariables(ast, &used);
    for (const QString& name : used) {
        if (!variables.contains(name)) { if (error) *error = QStringLiteral("FORMULA_UNKNOWN_VARIABLE: %1").arg(name); return false; }
    }
    return true;
}

bool FormulaEngine::evaluatePreview(const QString& expression, const QHash<QString, double>& variables,
                                    double* result, QString* error) const
{
    if (!result) return false;
    if (error) error->clear();
    Parser parser(expression);
    auto ast = parser.parse(error);
    return ast && evaluateNode(ast, [&](const QString& name, double* value) {
        const auto it = variables.constFind(name); if (it == variables.cend()) return false; *value = it.value(); return true;
    }, result, error);
}

bool FormulaEngine::inspectTestingFormula(const QString& expression, QStringList* references,
                                         QStringList* enumReferences, QString* error,
                                         QJsonObject* compiledAst)
{
    const auto* compiled = compileTestingFormula(expression, error);
    if (!compiled) return false;
    if (references) *references = compiled->dependencies;
    if (enumReferences) *enumReferences = compiled->enumDependencies;
    if (compiledAst) *compiledAst = testingAstJson(*compiled->ast);
    return true;
}

bool FormulaEngine::evaluateTestingFormula(const QString& expression, bool partialLogic,
                                          const TestingVariable& variable, double* result,
                                          QString* error)
{
    if (!result || !variable) return false;
    const auto* compiled = compileTestingFormula(expression, error);
    if (!compiled) return false;
    // Keep ownership across user callbacks, even if a callback compiles a
    // second formula whose cache insertion evicts this entry.
    const auto ast = compiled->ast;
    const auto value = evaluateTestingNode(*ast, partialLogic, variable, error);
    if (!value) return false;
    if (!std::isfinite(value->value)) {
        if (error) *error = QStringLiteral("FORMULA_RESULT_NOT_FINITE");
        return false;
    }
    if (error) error->clear();
    *result = value->value;
    return true;
}

bool FormulaEngine::configure(const QVector<TelemetryDefinition>& definitions, QStringList* errors)
{
    impl_->formulas.clear(); impl_->order.clear(); impl_->dependents.clear();
    impl_->position.clear(); if (errors) errors->clear();
    QHash<QString, int> indices;
    struct ParsedExpression {
        std::shared_ptr<Node> ast;
        QString error;
    };
    QHash<QString, ParsedExpression> parsedExpressions;
    for (int i = 0; i < definitions.size(); ++i) indices.insert(definitions.at(i).id, i);
    QSet<QString> ambiguousAliases;
    for (int i = 0; i < definitions.size(); ++i) {
        for (const QString& rawAlias : definitions.at(i).aliases) {
            const QString alias = rawAlias.trimmed();
            if (alias.isEmpty() || ambiguousAliases.contains(alias)) continue;
            const auto existing = indices.constFind(alias);
            if (existing == indices.cend()) indices.insert(alias, i);
            else if (existing.value() != i) {
                indices.remove(alias);
                ambiguousAliases.insert(alias);
            }
        }
    }
    QHash<int, int> compiledByIndex;
    for (int i = 0; i < definitions.size(); ++i) {
        if (!definitions.at(i).enabled) continue;
        const QString signTelemetryId = definitions.at(i).signTelemetryId.trimmed();
        if (!definitions.at(i).formula && signTelemetryId.isEmpty()) continue;
        Impl::Compiled compiled;
        compiled.index = i;
        if (definitions.at(i).formula) {
            compiled.formula = *definitions.at(i).formula;
        } else {
            compiled.formula.type = FormulaType::ArithmeticExpression;
            compiled.formula.expression = QStringLiteral("raw * k + b");
            compiled.formula.parameters.insert(QStringLiteral("k"),
                definitions.at(i).scale.value_or(1.0));
            compiled.formula.parameters.insert(QStringLiteral("b"), definitions.at(i).bias);
        }
        QString expression = compiled.formula.expression;
        if (compiled.formula.type == FormulaType::Direct && expression.trimmed().isEmpty())
            expression = QStringLiteral("raw");
        if (compiled.formula.type == FormulaType::Linear) expression = QStringLiteral("raw * k + b");
        if (!signTelemetryId.isEmpty()) {
            const QRegularExpression rawToken(QStringLiteral(
                "(?<![A-Za-z0-9_])raw(?![A-Za-z0-9_])"),
                QRegularExpression::CaseInsensitiveOption);
            expression.replace(rawToken, QStringLiteral(
                "(raw * (1 - 2 * (%1 != 0)))").arg(signTelemetryId));
            if (!compiled.formula.dependencies.contains(signTelemetryId))
                compiled.formula.dependencies.append(signTelemetryId);
        }
        const bool expressionRequired = compiled.formula.type == FormulaType::ArithmeticExpression
            || compiled.formula.type == FormulaType::DerivedExpression
            || compiled.formula.type == FormulaType::CustomRegisteredFunction;
        if (expressionRequired && expression.trimmed().isEmpty()) {
            if (errors) errors->append(QStringLiteral("%1: FORMULA_SYNTAX_ERROR: empty expression")
                                           .arg(definitions.at(i).id));
            continue;
        }
        if (!expression.isEmpty()) {
            QString error;
            const auto cached = parsedExpressions.constFind(expression);
            if (cached != parsedExpressions.cend()) {
                compiled.ast = cached->ast;
                error = cached->error;
            } else {
                Parser parser(expression);
                compiled.ast = parser.parse(&error);
                parsedExpressions.insert(expression, ParsedExpression{compiled.ast, error});
            }
            if (!compiled.ast) { if (errors) errors->append(QStringLiteral("%1: FORMULA_SYNTAX_ERROR: %2").arg(definitions.at(i).id, error)); continue; }
            if (!validateFunctions(compiled.ast, &error)) {
                if (errors) errors->append(QStringLiteral("%1: %2").arg(definitions.at(i).id, error));
                continue;
            }
        }
        bool parametersValid = true;
        parametersValid = compiled.formula.maxAgeMs >= 0;
        if (compiled.formula.missingPolicy == MissingDependencyPolicy::UseDefault)
            parametersValid = parametersValid
                && numericParameter(compiled.formula.parameters, QStringLiteral("default"));
        if (compiled.formula.type == FormulaType::Linear)
            parametersValid = parametersValid
                && numericParameter(compiled.formula.parameters, QStringLiteral("k"))
                && numericParameter(compiled.formula.parameters, QStringLiteral("b"));
        else if (compiled.formula.type == FormulaType::Polynomial) {
            const QVariantList coefficients = compiled.formula.parameters
                .value(QStringLiteral("coefficients")).toList();
            parametersValid = !coefficients.isEmpty();
            for (const QVariant& coefficient : coefficients) {
                bool ok = false;
                coefficient.toDouble(&ok);
                parametersValid = parametersValid && ok;
            }
        } else if (compiled.formula.type == FormulaType::LookupTable
                   || compiled.formula.type == FormulaType::PiecewiseLinear) {
            const QVariantList points = compiled.formula.parameters
                .value(QStringLiteral("points")).toList();
            parametersValid = points.size() >= 2;
            for (const QVariant& point : points) {
                const QVariantMap map = point.toMap();
                bool xOk = false, yOk = false;
                map.value(QStringLiteral("x")).toDouble(&xOk);
                map.value(QStringLiteral("y")).toDouble(&yOk);
                parametersValid = parametersValid && xOk && yOk;
            }
        }
        if (!parametersValid) {
            if (errors) errors->append(QStringLiteral("%1: FORMULA_INVALID_PARAMETER")
                                           .arg(definitions.at(i).id));
            continue;
        }
        if (compiled.ast) {
            QSet<QString> usedVariables;
            collectVariables(compiled.ast, &usedVariables);
            const QSet<QString> declaredDependencies(
                compiled.formula.dependencies.cbegin(), compiled.formula.dependencies.cend());
            for (const QString& variable : usedVariables) {
                if (variable == QStringLiteral("raw") || variable == QStringLiteral("k")
                    || variable == QStringLiteral("b")) continue;
                if (!indices.contains(variable)) {
                    if (errors) errors->append(QStringLiteral("%1: FORMULA_UNKNOWN_VARIABLE: %2")
                                                   .arg(definitions.at(i).id, variable));
                } else if (!declaredDependencies.contains(variable)) {
                    if (errors) errors->append(QStringLiteral(
                        "%1: FORMULA_DEPENDENCY_NOT_DECLARED: %2")
                        .arg(definitions.at(i).id, variable));
                }
            }
        }
        for (const QString& dependency : compiled.formula.dependencies) {
            if (!definitions.at(i).isDerived && dependency == QStringLiteral("raw")) continue;
            if (!indices.contains(dependency)) { if (errors) errors->append(QStringLiteral("%1: DERIVED_DEPENDENCY_MISSING: %2").arg(definitions.at(i).id, dependency)); }
            else compiled.dependencies.append(indices.value(dependency));
        }
        if (!definitions.at(i).isDerived && !compiled.dependencies.contains(i)) compiled.dependencies.prepend(i);
        compiledByIndex.insert(i, impl_->formulas.size()); impl_->formulas.append(std::move(compiled));
    }
    QVector<int> state(definitions.size(), 0);
    std::function<bool(int)> visit = [&](int index) {
        if (!compiledByIndex.contains(index)) return true;
        if (state[index] == 1) { if (errors) errors->append(QStringLiteral("FORMULA_CIRCULAR_DEPENDENCY: %1").arg(definitions.at(index).id)); return false; }
        if (state[index] == 2) return true;
        state[index] = 1;
        for (int dependency : impl_->formulas.at(compiledByIndex.value(index)).dependencies)
            if (dependency != index && !visit(dependency)) return false;
        state[index] = 2; impl_->order.append(compiledByIndex.value(index)); return true;
    };
    bool ok = true;
    for (const auto& formula : impl_->formulas) ok = visit(formula.index) && ok;
    impl_->position.fill(-1, impl_->formulas.size());
    for (int position = 0; position < impl_->order.size(); ++position)
        impl_->position[impl_->order.at(position)] = position;
    for (int compiledIndex = 0; compiledIndex < impl_->formulas.size(); ++compiledIndex)
        for (int dependency : impl_->formulas.at(compiledIndex).dependencies)
            impl_->dependents[dependency].append(compiledIndex);
    return ok && (!errors || errors->isEmpty());
}

QVector<int> FormulaEngine::evaluateChanged(TelemetryStore* store, const QSet<int>& changedIndices,
                                            QStringList* errors) const
{
    QVector<int> updated;
    if (!store) return updated;
    QVector<bool> evaluated(impl_->formulas.size(), false);
    QSet<int> currentFrame = changedIndices;
    using Pending = QPair<int, int>;
    std::priority_queue<Pending, std::vector<Pending>, std::greater<Pending>> pending;
    const auto enqueueDependents = [&](int variableIndex) {
        const auto found = impl_->dependents.constFind(variableIndex);
        if (found == impl_->dependents.cend()) return;
        for (int compiledIndex : found.value()) {
            ++dependencyVisitCount_;
            const int position = impl_->position.at(compiledIndex);
            if (position >= 0) pending.push({position, compiledIndex});
        }
    };
    for (int index : changedIndices) enqueueDependents(index);
    while (!pending.empty()) {
        const int compiledIndex = pending.top().second;
        pending.pop();
        if (evaluated.at(compiledIndex)) continue;
        evaluated[compiledIndex] = true;
        const auto& compiled = impl_->formulas.at(compiledIndex);
        const auto& definition = store->definition(compiled.index);
        const auto applicability = store->runtimeValue(compiled.index).applicability;
        if (applicability == TelemetryApplicability::NotApplicable
            || (!definition.decodeCondition.isEmpty()
                && applicability != TelemetryApplicability::Applicable)) continue;
        ++evaluationCount_;
        double result = 0.0; QString error;
        auto variable = [&](const QString& name, double* value) {
            if (name == QStringLiteral("raw")) { *value = store->runtimeValue(compiled.index).rawValue; return true; }
            if (name == QStringLiteral("k") || name == QStringLiteral("b")) { *value = compiled.formula.parameters.value(name, name == QStringLiteral("k") ? 1.0 : 0.0).toDouble(); return true; }
            const int index = store->indexForId(name); if (index < 0 || store->runtimeValue(index).quality != DataQuality::Valid) return false;
            *value = store->runtimeValue(index).engineeringValue; return true;
        };
        bool ok = false;
        if (compiled.formula.type == FormulaType::Polynomial) {
            const QVariantList coefficients = compiled.formula.parameters.value(QStringLiteral("coefficients")).toList();
            const double x = store->runtimeValue(compiled.index).rawValue; double power = 1.0; result = 0.0;
            for (const QVariant& coefficient : coefficients) { result += coefficient.toDouble() * power; power *= x; }
            ok = !coefficients.isEmpty() && std::isfinite(result);
        } else if (compiled.formula.type == FormulaType::LookupTable || compiled.formula.type == FormulaType::PiecewiseLinear) {
            const QVariantList points = compiled.formula.parameters.value(QStringLiteral("points")).toList();
            const double x = store->runtimeValue(compiled.index).rawValue;
            QVector<QPointF> values; for (const QVariant& point : points) { const auto map = point.toMap(); values.append({map.value(QStringLiteral("x")).toDouble(), map.value(QStringLiteral("y")).toDouble()}); }
            std::sort(values.begin(), values.end(), [](auto a, auto b){ return a.x() < b.x(); });
            if (!values.isEmpty()) {
                const QString interpolation = compiled.formula.parameters
                    .value(QStringLiteral("interpolation"), QStringLiteral("Linear")).toString();
                if (compiled.formula.type == FormulaType::LookupTable
                    && interpolation.compare(QStringLiteral("Nearest"), Qt::CaseInsensitive) == 0) {
                    const auto nearest = std::min_element(values.cbegin(), values.cend(),
                        [x](const QPointF& left, const QPointF& right) {
                            return std::abs(left.x() - x) < std::abs(right.x() - x);
                        });
                    result = nearest->y();
                } else {
                    result = values.first().y();
                    for (int i = 1; i < values.size(); ++i) {
                        if (x <= values[i].x()) {
                            const double span = values[i].x() - values[i - 1].x();
                            result = span == 0 ? values[i].y()
                                : values[i - 1].y() + (x - values[i - 1].x()) / span
                                    * (values[i].y() - values[i - 1].y());
                            break;
                        }
                        result = values[i].y();
                    }
                }
                ok = std::isfinite(result);
            }
        } else ok = compiled.ast && evaluateNode(compiled.ast, variable, &result, &error);
        // Ground receive time is shared with verdict calculations. Source
        // timestamps remain available for display but never span two clocks.
        qint64 timestamp = 0, oldest = std::numeric_limits<qint64>::max(), newest = 0;
        TelemetryObservationContext observation;
        bool first = true, compatible = true, sameBatch = true, usable = true;
        for (int dependency : compiled.dependencies) {
            const auto& runtime = store->runtimeValue(dependency);
            timestamp = qMax(timestamp, runtime.sourceTimestampNs);
            oldest = qMin(oldest, runtime.receiveTimestampNs);
            newest = qMax(newest, runtime.receiveTimestampNs);
            sameBatch &= currentFrame.contains(dependency);
            usable &= runtime.quality == DataQuality::Valid && runtime.hasValidSample
                && runtime.applicability == TelemetryApplicability::Applicable;
            const auto& source = runtime.observation;
            if (first) { observation = source; first = false; }
            else if (observation.isKnown() || source.isKnown()) compatible &= observation.compatibleWith(source);
            else compatible &= observation.sourceId == source.sourceId && observation.streamEpoch == source.streamEpoch
                && observation.clockDomain == source.clockDomain && observation.timeSegment == source.timeSegment;
        }
        // Legacy frames without an epoch can still use same-frame conversions.
        // Do not combine such values with a previous frame's cached samples.
        const bool multiple = compiled.dependencies.size() > 1;
        if (multiple && (!observation.isKnown() || oldest <= 0)) compatible &= sameBatch;
        const bool stale = multiple && oldest > 0 && newest - oldest > qint64(compiled.formula.maxAgeMs) * 1000000LL;
        if (!compatible || !usable) {
            // Neither KeepLast nor UseDefault can legitimize a cross-epoch result.
            ok = false;
            observation = {};
            error = compatible ? QStringLiteral("INVALID_SAMPLE") : QStringLiteral("OBSERVATION_CONTEXT_MISMATCH");
        }
        if (!ok && compatible && usable && compiled.formula.missingPolicy == MissingDependencyPolicy::KeepLast) {
            if (errors) errors->append(QStringLiteral("%1: %2").arg(definition.id, error));
            continue;
        }
        if (!ok && compatible && usable && compiled.formula.missingPolicy == MissingDependencyPolicy::UseDefault) {
            result = compiled.formula.parameters.value(QStringLiteral("default"), 0.0).toDouble();
            ok = true;
        }
        currentFrame.insert(compiled.index);
        store->setCalculatedValue(compiled.index, result, ok ? (stale ? DataQuality::Stale : DataQuality::Valid) : DataQuality::Invalid, timestamp, definition.isDerived, &observation);
        if (!ok && errors) errors->append(QStringLiteral("%1: %2").arg(definition.id, error));
        updated.append(compiled.index);
        enqueueDependents(compiled.index);
    }
    return updated;
}
