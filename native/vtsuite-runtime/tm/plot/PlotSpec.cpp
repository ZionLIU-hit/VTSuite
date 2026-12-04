#include "PlotSpec.h"
#include <QJsonArray>
#include <cmath>
#include <QSet>
#include <QUuid>
namespace VtmPlot {
namespace {
QJsonObject axisJson(const AxisSpec& a){return {{"automatic",a.automatic},{"min",a.minimum},{"max",a.maximum},{"label",a.label}};}
AxisSpec axis(const QJsonObject& j){return {j.value("automatic").toBool(true),j.value("min").toDouble(),j.value("max").toDouble(1),j.value("label").toString()};}
QJsonObject view3dJson(const View3DSpec& view)
{
    QJsonObject json{{"azimuth",view.azimuth},{"elevation",view.elevation},
        {"zoom",view.zoom},{"projection",view.projection}};
    if(view.panX!=0||view.panY!=0) {
        json.insert("panX",view.panX);
        json.insert("panY",view.panY);
    }
    if(view.equalScale)json.insert("equalScale",true);
    if(!view.showStart)json.insert("showStart",false);
    if(!view.showEnd)json.insert("showEnd",false);
    return json;
}
View3DSpec view3dSpec(const QJsonObject& json)
{
    return {json.value("azimuth").toDouble(45),json.value("elevation").toDouble(28),
        json.value("zoom").toDouble(1),json.value("projection").toString("orthographic"),
        json.value("panX").toDouble(),json.value("panY").toDouble(),
        json.value("equalScale").toBool(),json.value("showStart").toBool(true),
        json.value("showEnd").toBool(true)};
}
QString typeName(Type t){return t==Type::XYZ?"XYZ":t==Type::XY?"XY":t==Type::State?"STATE":"TIME";}
QJsonObject legendSpecJson(const LegendSpec& spec)
{
    QJsonObject json;
    if(spec.positionMode!="preset")json.insert("positionMode",spec.positionMode);
    if(spec.sizeMode!="auto")json.insert("sizeMode",spec.sizeMode);
    if(spec.preset!="northeast")json.insert("preset",spec.preset);
    if(spec.axesRightReserveRatio!=0)json.insert("axesRightReserveRatio",spec.axesRightReserveRatio);
    if(spec.axesBottomReserveRatio!=0)json.insert("axesBottomReserveRatio",spec.axesBottomReserveRatio);
    if(spec.positionMode=="custom"||spec.sizeMode=="manual")json.insert("figureRect",QJsonObject{
        {"x",spec.figureRect.x()},{"y",spec.figureRect.y()},
        {"width",spec.figureRect.width()},{"height",spec.figureRect.height()}});
    if(spec.columns!=0)json.insert("columns",spec.columns);
    return json;
}
LegendSpec legendSpec(const QJsonObject& json)
{
    LegendSpec spec;
    spec.positionMode=json.value("positionMode").toString("preset");
    spec.sizeMode=json.value("sizeMode").toString("auto");
    spec.preset=json.value("preset").toString("northeast");
    spec.axesRightReserveRatio=json.value("axesRightReserveRatio").toDouble(0);
    spec.axesBottomReserveRatio=json.value("axesBottomReserveRatio").toDouble(0);
    spec.columns=json.value("columns").toInt(0);
    const auto rect=json.value("figureRect").toObject();
    spec.figureRect={rect.value("x").toDouble(),rect.value("y").toDouble(),
        rect.value("width").toDouble(),rect.value("height").toDouble()};
    return spec;
}
bool validLegendSpec(const LegendSpec& spec)
{
    static const QSet<QString> presets{
        "northeast","northwest","southeast","southwest","outside-right","outside-bottom"};
    if((spec.positionMode!="preset"&&spec.positionMode!="custom")
       ||(spec.sizeMode!="auto"&&spec.sizeMode!="manual")
       ||!std::isfinite(spec.axesRightReserveRatio)||spec.axesRightReserveRatio<0||spec.axesRightReserveRatio>=1
       ||!std::isfinite(spec.axesBottomReserveRatio)||spec.axesBottomReserveRatio<0||spec.axesBottomReserveRatio>=1
       ||!presets.contains(spec.preset)||spec.columns<0||spec.columns>12)return false;
    if(spec.positionMode=="custom"||spec.sizeMode=="manual") {
        const auto r=spec.figureRect;
        return std::isfinite(r.x())&&std::isfinite(r.y())
            &&std::isfinite(r.width())&&std::isfinite(r.height())
            &&r.x()>=0&&r.y()>=0&&r.x()<1&&r.y()<1
            &&r.width()>0&&r.height()>0
            &&r.right()<=1&&r.bottom()<=1;
    }
    return true;
}
}
QColor defaultSeriesColor(int index)
{
    static const QVector<QColor> colors{
        QColor("#0070c0"),QColor("#ed7d31"),QColor("#70ad47"),
        QColor("#a55eea"),QColor("#009999"),QColor("#c0504d")
    };
    const int paletteIndex=(index%colors.size()+colors.size())%colors.size();
    return colors[paletteIndex];
}
Qt::PenStyle qtPenStyle(LinePattern pattern)
{
    switch(pattern) {
    case LinePattern::Dash: return Qt::DashLine;
    case LinePattern::DashDot: return Qt::DashDotLine;
    case LinePattern::Dot: return Qt::DotLine;
    case LinePattern::Solid: return Qt::SolidLine;
    }
    return Qt::SolidLine;
}
QString linePatternName(LinePattern pattern)
{
    switch(pattern) {
    case LinePattern::Dash: return QStringLiteral("DASH");
    case LinePattern::DashDot: return QStringLiteral("DASHDOT");
    case LinePattern::Dot: return QStringLiteral("DOT");
    case LinePattern::Solid: return QStringLiteral("SOLID");
    }
    return QStringLiteral("SOLID");
}
bool linePatternFromName(const QString& name,LinePattern* pattern)
{
    if(!pattern)return false;
    if(name==QStringLiteral("SOLID"))*pattern=LinePattern::Solid;
    else if(name==QStringLiteral("DASH"))*pattern=LinePattern::Dash;
    else if(name==QStringLiteral("DASHDOT"))*pattern=LinePattern::DashDot;
    else if(name==QStringLiteral("DOT"))*pattern=LinePattern::Dot;
    else return false;
    return true;
}
void ensureIdentities(PlotSpec* spec)
{
    if(!spec)return;
    QSet<QString> panels,series;
    QVector<QRgb> usedColors;
    int colorIndex=0;
    const auto ensureColor=[&](QColor& color){
        if(color.isValid()) {
            if(!usedColors.contains(color.rgba()))usedColors.append(color.rgba());
            ++colorIndex;return;
        }
        int paletteIndex=colorIndex;
        for(int offset=0;offset<6;++offset) {
            const int candidate=(colorIndex+offset)%6;
            if(!usedColors.contains(defaultSeriesColor(candidate).rgba())) {
                paletteIndex=candidate;break;
            }
        }
        color=defaultSeriesColor(paletteIndex);
        usedColors.append(color.rgba());
        ++colorIndex;
    };
    const auto keep=[](QString& id,QSet<QString>& seen){
        if(id.isEmpty()||seen.contains(id))id=QUuid::createUuid().toString(QUuid::WithoutBraces);
        seen.insert(id);
    };
    for(auto& panel:spec->panels){
        keep(panel.id,panels);
        for(auto& item:panel.series) {
            keep(item.id,series);
            ensureColor(item.color);
        }
        for(auto& item:panel.trajectories3d) {
            keep(item.id,series);
            ensureColor(item.color);
        }
    }
}
bool resizeLayoutPreservingSeries(PlotSpec* spec,int rows,int columns,QString* error)
{
    const auto fail=[error](const QString& message){if(error)*error=message;return false;};
    if(!spec||rows<1||columns<1||qint64(rows)*columns>36)
        return fail(QStringLiteral("布局须为1至36个子图。"));
    PlotSpec changed=*spec;
    const int requested=rows*columns;
    if(requested<changed.panels.size()) {
        for(int sourceIndex=requested;sourceIndex<changed.panels.size();++sourceIndex) {
            const auto& source=changed.panels[sourceIndex];
            const bool hasContent=!source.series.isEmpty()||!source.trajectories3d.isEmpty()
                ||!source.xTelemetryId.isEmpty();
            if(!hasContent)continue;
            int destinationIndex=-1;
            for(int index=0;index<requested;++index) {
                const auto& destination=changed.panels[index];
                if(destination.type!=source.type)continue;
                if(source.type==Type::XY&&destination.xTelemetryId!=source.xTelemetryId)continue;
                destinationIndex=index;
                break;
            }
            if(destinationIndex<0)
                return fail(QStringLiteral("缩小布局会移除无法合并的子图。请先将曲线移到同类型子图；XY 子图还须使用相同 X 遥测。"));
            auto& destination=changed.panels[destinationIndex];
            for(const auto& item:source.series)destination.series.append(item);
            for(const auto& item:source.trajectories3d)destination.trajectories3d.append(item);
        }
        changed.panels.resize(requested);
    } else if(requested>changed.panels.size()) {
        Type addedType=Type::Time;
        if(!changed.panels.isEmpty()
            &&(changed.panels.first().type==Type::Time||changed.panels.first().type==Type::State))
            addedType=changed.panels.first().type;
        while(changed.panels.size()<requested) {
            PanelSpec panel;panel.type=addedType;changed.panels.append(panel);
        }
    }
    changed.rows=rows;changed.columns=columns;
    ensureIdentities(&changed);
    if(!validate(changed,error))return false;
    *spec=std::move(changed);
    if(error)error->clear();
    return true;
}
QStringList telemetryIds(const PlotSpec& spec){QStringList ids;for(const auto& p:spec.panels){for(const auto& t:p.trajectories3d)for(const auto& id:{t.xTelemetryId,t.yTelemetryId,t.zTelemetryId})if(!ids.contains(id))ids.append(id);if(!p.xTelemetryId.isEmpty()&&!ids.contains(p.xTelemetryId))ids.append(p.xTelemetryId);for(const auto& s:p.series)if(!ids.contains(s.telemetryId))ids.append(s.telemetryId);}return ids;}
bool validate(const PlotSpec& spec,QString* error){auto bad=[&](QString why){if(error)*error=why;return false;};if(spec.rows<1||spec.columns<1||qint64(spec.rows)*spec.columns>36||spec.panels.size()!=spec.rows*spec.columns)return bad(QStringLiteral("布局须为1至36个子图，子图数须与布局一致。"));if(spec.windowSeconds<1||spec.windowSeconds>86400)return bad(QStringLiteral("时间窗口须为1至86400秒。"));int series=0;for(const auto& p:spec.panels){
if(!validLegendSpec(p.legendSpec))return bad(QStringLiteral("图例位置、相对区域或列数无效。"));
if(p.xValueMode!="raw"&&p.xValueMode!="decoded")return bad(QStringLiteral("未知X取值方式。"));for(const auto& s:p.series)if(s.valueMode!="raw"&&s.valueMode!="decoded")return bad(QStringLiteral("未知曲线取值方式。"));for(const auto& t:p.trajectories3d)for(const auto& mode:{t.xValueMode,t.yValueMode,t.zValueMode})if(mode!="raw"&&mode!="decoded")return bad(QStringLiteral("未知三维取值方式。"));
for(const auto& s:p.series)if(!std::isfinite(s.lineWidth)||s.lineWidth<=0||int(s.linePattern)<int(LinePattern::Solid)||int(s.linePattern)>int(LinePattern::Dot))return bad(QStringLiteral("曲线线宽或笔画样式无效。"));for(const auto& t:p.trajectories3d)if(!std::isfinite(t.lineWidth)||t.lineWidth<=0)return bad(QStringLiteral("轨迹线宽须为正有限数。"));
if(p.toleranceNs<0)return bad(QStringLiteral("配对容差不可为负。"));
if(p.type==Type::XYZ){if(p.trajectories3d.isEmpty())return bad(QStringLiteral("XYZ子图至少需要一条三维轨迹。"));if(!p.series.isEmpty()||!p.xTelemetryId.isEmpty())return bad(QStringLiteral("XYZ子图须使用独立三维轨迹。"));for(const auto& t:p.trajectories3d)if(t.xTelemetryId.isEmpty()||t.yTelemetryId.isEmpty()||t.zTelemetryId.isEmpty())return bad(QStringLiteral("XYZ轨迹缺少X/Y/Z遥测。"));if(!std::isfinite(p.view3d.azimuth)||!std::isfinite(p.view3d.elevation)||!std::isfinite(p.view3d.zoom)||p.view3d.zoom<=0||!std::isfinite(p.view3d.panX)||!std::isfinite(p.view3d.panY))return bad(QStringLiteral("三维视角须为有限数且缩放大于0。"));if(p.view3d.projection!="orthographic"&&p.view3d.projection!="perspective")return bad(QStringLiteral("未知三维投影。"));}
else if(!p.trajectories3d.isEmpty())return bad(QStringLiteral("三维轨迹只能用于XYZ子图。"));
if(p.type==Type::XY&&p.xTelemetryId.isEmpty())return bad(QStringLiteral("XY图缺少X遥测。"));for(const auto* a:{&p.xAxis,&p.leftAxis,&p.rightAxis,&p.zAxis})if(!a->automatic&&(!std::isfinite(a->minimum)||!std::isfinite(a->maximum)||a->minimum>=a->maximum))return bad(QStringLiteral("手动轴范围须为有限数且最小值小于最大值。"));for(const auto& s:p.series)if(s.telemetryId.isEmpty())return bad(QStringLiteral("曲线缺少遥测ID。"));series+=p.series.size()+p.trajectories3d.size();}if(series>200)return bad(QStringLiteral("曲线数量超过200。"));return true;}
QJsonObject toJson(const PlotSpec& input){PlotSpec spec=input;for(int p=0;p<spec.panels.size();++p){auto& panel=spec.panels[p];if(panel.id.isEmpty())panel.id=QString("legacy-panel-%1").arg(p+1);for(int i=0;i<panel.series.size();++i)if(panel.series[i].id.isEmpty())panel.series[i].id=QString("legacy-series-%1-%2").arg(p+1).arg(i+1);for(int i=0;i<panel.trajectories3d.size();++i)if(panel.trajectories3d[i].id.isEmpty())panel.trajectories3d[i].id=QString("legacy-trajectory-%1-%2").arg(p+1).arg(i+1);}QJsonArray panels;for(const auto& p:spec.panels){QJsonArray trajectories;for(const auto& t:p.trajectories3d)trajectories.append(QJsonObject{{"xTelemetryId",t.xTelemetryId},{"yTelemetryId",t.yTelemetryId},{"zTelemetryId",t.zTelemetryId},{"label",t.label},{"color",t.color.isValid()?t.color.name(t.color.alpha()<255?QColor::HexArgb:QColor::HexRgb):QString{}},{"lineWidth",t.lineWidth},{"visible",t.visible},{"id",t.id},{"xValueMode",t.xValueMode},{"yValueMode",t.yValueMode},{"zValueMode",t.zValueMode}});QJsonArray series;for(const auto& s:p.series)series.append(QJsonObject{{"telemetryId",s.telemetryId},{"label",s.label},{"color",s.color.isValid()?s.color.name(s.color.alpha()<255?QColor::HexArgb:QColor::HexRgb):QString{}},{"style",s.style==Style::Stairs?"STAIRS":"LINE"},{"axis",s.axis==Axis::Right?"RIGHT":"LEFT"},{"lineWidth",s.lineWidth},{"linePattern",linePatternName(s.linePattern)},{"visible",s.visible},{"id",s.id},{"valueMode",s.valueMode}});const auto encodedLegend=legendSpecJson(p.legendSpec);QJsonObject encodedPanel{{"id",p.id},{"xValueMode",p.xValueMode},{"title",p.title},{"type",typeName(p.type)},{"xTelemetryId",p.xTelemetryId},{"series",series},{"xAxis",axisJson(p.xAxis)},{"leftAxis",axisJson(p.leftAxis)},{"rightAxis",axisJson(p.rightAxis)},{"grid",p.grid},{"legend",p.legend},{"toleranceNs",QString::number(p.toleranceNs)},{"zAxis",axisJson(p.zAxis)},{"trajectories3d",trajectories},{"view3d",view3dJson(p.view3d)}};if(!encodedLegend.isEmpty())encodedPanel.insert("legendSpec",encodedLegend);panels.append(encodedPanel);}return {{"title",spec.title},{"layout",QJsonObject{{"rows",spec.rows},{"columns",spec.columns}}},{"panels",panels},{"windowSeconds",spec.windowSeconds}};}
bool fromJson(const QJsonObject& j,PlotSpec* out,QString* error){PlotSpec spec;spec.title=j.value("title").toString();const auto layout=j.value("layout").toObject();spec.rows=layout.value("rows").toInt(1);spec.columns=layout.value("columns").toInt(1);spec.windowSeconds=j.value("windowSeconds").toInt(600);for(const auto& value:j.value("panels").toArray()){const auto p=value.toObject();PanelSpec panel;panel.id=p.value("id").toString(QString("legacy-panel-%1").arg(spec.panels.size()+1));panel.xValueMode=p.value("xValueMode").toString("decoded");const auto type=p.value("type").toString();if(type!="TIME"&&type!="STATE"&&type!="XY"&&type!="XYZ"){if(error)*error=QStringLiteral("未知绘图类型：")+type;return false;}panel.type=type=="XYZ"?Type::XYZ:type=="XY"?Type::XY:type=="STATE"?Type::State:Type::Time;panel.title=p.value("title").toString();panel.xTelemetryId=p.value("xTelemetryId").toString();panel.xAxis=axis(p.value("xAxis").toObject());panel.leftAxis=axis(p.value("leftAxis").toObject());panel.rightAxis=axis(p.value("rightAxis").toObject());panel.grid=p.value("grid").toBool(true);panel.legend=p.value("legend").toBool(true);panel.legendSpec=legendSpec(p.value("legendSpec").toObject());panel.toleranceNs=p.value("toleranceNs").toString().toLongLong();panel.zAxis=axis(p.value("zAxis").toObject());panel.view3d=view3dSpec(p.value("view3d").toObject());for(const auto& tv:p.value("trajectories3d").toArray()){const auto t=tv.toObject();panel.trajectories3d.append({t.value("xTelemetryId").toString(),t.value("yTelemetryId").toString(),t.value("zTelemetryId").toString(),t.value("label").toString(),QColor(t.value("color").toString()),t.value("visible").toBool(true),t.value("id").toString(QString("legacy-trajectory-%1-%2").arg(spec.panels.size()+1).arg(panel.trajectories3d.size()+1)),t.value("xValueMode").toString("decoded"),t.value("yValueMode").toString("decoded"),t.value("zValueMode").toString("decoded"),t.value("lineWidth").toDouble(2)});}for(const auto& sv:p.value("series").toArray()){const auto s=sv.toObject();const auto style=s.value("style").toString("LINE"),side=s.value("axis").toString("LEFT");LinePattern pattern;if((style!="LINE"&&style!="STAIRS")||(side!="LEFT"&&side!="RIGHT")||!linePatternFromName(s.value("linePattern").toString("SOLID"),&pattern)){if(error)*error=QStringLiteral("未知曲线样式、笔画样式或轴。");return false;}panel.series.append({s.value("telemetryId").toString(),s.value("label").toString(),QColor(s.value("color").toString()),style=="STAIRS"?Style::Stairs:Style::Line,side=="RIGHT"?Axis::Right:Axis::Left,s.value("visible").toBool(true),s.value("id").toString(QString("legacy-series-%1-%2").arg(spec.panels.size()+1).arg(panel.series.size()+1)),s.value("valueMode").toString("decoded"),s.value("lineWidth").toDouble(2),pattern});}spec.panels.append(panel);}if(!validate(spec,error))return false;ensureIdentities(&spec);if(out)*out=std::move(spec);return true;}
PlotSpec preset(Type type,const QStringList& ids,int rows,int columns){PlotSpec spec;spec.rows=rows;spec.columns=columns;spec.panels.resize(rows*columns);for(auto& p:spec.panels)p.type=type;if(type==Type::XYZ){if(ids.size()>=3)spec.panels[0].trajectories3d.append({ids[0],ids[1],ids[2]});}else if(type==Type::XY){if(!ids.isEmpty())spec.panels[0].xTelemetryId=ids.first();for(int i=1;i<ids.size();++i)spec.panels[0].series.append({ids[i]});}else for(int i=0;i<ids.size();++i){SeriesSpec s;s.telemetryId=ids[i];if(type==Type::State)s.style=Style::Stairs;spec.panels[spec.panels.size()==1?0:i%spec.panels.size()].series.append(s);}ensureIdentities(&spec);return spec;}
QString titleFor(const PlotSpec& s,const QHash<QString,QString>& names){const auto ids=telemetryIds(s);if(ids.isEmpty())return QStringLiteral("绘图");auto label=[&](const QString& id){return names.value(id,id);};if(s.panels.size()==1&&s.panels[0].type==Type::XY&&ids.size()>1)return label(ids[0])+QStringLiteral(" / ")+label(ids[1]);return ids.size()==1?label(ids.first()):QStringLiteral("%1 等 %2 项").arg(label(ids.first())).arg(ids.size());}
}
