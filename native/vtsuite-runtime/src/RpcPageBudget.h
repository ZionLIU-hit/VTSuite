#pragma once

#include "RuntimeError.h"
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>

namespace vtsuite {
class RpcPageBudget {
public:
    explicit RpcPageBudget(const QJsonObject& header, qsizetype limit = 900 * 1024)
        : bytes_(QJsonDocument(header).toJson(QJsonDocument::Compact).size()), limit_(limit) {
        require(bytes_ < limit_, "RESPONSE_TOO_LARGE", "响应元数据超过单次读取上限。");
    }

    bool append(QJsonArray& page, const QJsonObject& item, int copies = 1) {
        const auto size = copies * (QJsonDocument(item).toJson(QJsonDocument::Compact).size() + 1);
        if (bytes_ + size > limit_) {
            require(!page.isEmpty(), "RESPONSE_TOO_LARGE", "单条记录超过单次读取上限。");
            return false;
        }
        page.append(item);
        bytes_ += size;
        return true;
    }

private:
    qsizetype bytes_;
    qsizetype limit_;
};
}
