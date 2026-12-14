#pragma once
#include <QStringList>
#include <initializer_list>

namespace vtsuite {
// Match the UI: whitespace separates terms, each term matches any one
// field, and all terms must occur in the same row before pagination.
class SearchMatcher final {
public:
  explicit SearchMatcher(const QString& query)
      : terms_(query.simplified().split(' ', Qt::SkipEmptyParts)) {}

  bool empty() const { return terms_.isEmpty(); }
  bool operator()(std::initializer_list<QString> fields) const {
    for (const auto& term : terms_) {
      bool found = false;
      for (const auto& field : fields) {
        if (field.contains(term, Qt::CaseInsensitive)) { found = true; break; }
      }
      if (!found) return false;
    }
    return true;
  }
private:
  QStringList terms_;
};
}
