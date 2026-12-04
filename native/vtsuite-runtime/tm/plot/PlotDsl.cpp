#include "PlotDsl.h"
#include <QVariant>
#include <QRegularExpression>
#include <QJsonDocument>
#include <cmath>
namespace VtmPlot {namespace {
enum class Kind{Id,String,Number,Lp,Rp,Lb,Rb,Comma,Equals,Nl,Eof};
struct Token{Kind kind;QString text;int line,column;};
[[noreturn]] void fail(const Token& token,const QString& command,const QString& why){throw DslError{token.line,token.column,command,why};}
QVector<Token> tokenize(const QString& text){QVector<Token> out;int pos=0,line=1,col=1;auto advance=[&]{if(text[pos]=='\n'){++line;col=1;}else ++col;++pos;};while(pos<text.size()){const QChar c=text[pos];if(c=='\r'||c==' '||c=='\t'){advance();continue;}if(c=='#'){while(pos<text.size()&&text[pos]!='\n')advance();continue;}const int l=line,k=col;if(c=='\n'){out.append({Kind::Nl,"",l,k});advance();continue;}if(c=='"'){advance();QString s;while(pos<text.size()&&text[pos]!='"'){if(text[pos]=='\\'){advance();if(pos==text.size())fail({Kind::String,"",l,k},"string",QStringLiteral("字符串缺少结尾。"));const auto esc=text[pos];if(esc=='n')s+='\n';else if(esc=='"'||esc=='\\')s+=esc;else fail({Kind::String,"",line,col},"string",QStringLiteral("不支持的转义。"));advance();}else{if(text[pos]=='\n')fail({Kind::String,"",l,k},"string",QStringLiteral("字符串不可直接跨行。"));s+=text[pos];advance();}}if(pos==text.size())fail({Kind::String,"",l,k},"string",QStringLiteral("字符串缺少结尾。"));advance();out.append({Kind::String,s,l,k});continue;}if(c.isLetter()||c=='_'){QString s;while(pos<text.size()&&(text[pos].isLetterOrNumber()||text[pos]=='_')){s+=text[pos];advance();}out.append({Kind::Id,s,l,k});continue;}if(c.isDigit()||c=='-'||c=='+'||c=='.'){const auto match=QRegularExpression(QStringLiteral("^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?")).match(text.mid(pos));if(!match.hasMatch())fail({Kind::Number,"",l,k},"number",QStringLiteral("无效数字或不支持表达式。"));const auto s=match.captured();for(int i=0;i<s.size();++i)advance();out.append({Kind::Number,s,l,k});continue;}Kind kind;switch(c.unicode()){case '(':kind=Kind::Lp;break;case ')':kind=Kind::Rp;break;case '[':kind=Kind::Lb;break;case ']':kind=Kind::Rb;break;case ',':kind=Kind::Comma;break;case '=':kind=Kind::Equals;break;default:fail({Kind::Id,QString(c),l,k},QString(c),QStringLiteral("不支持的字符或操作。"));}out.append({kind,QString(c),l,k});advance();}out.append({Kind::Eof,"",line,col});return out;}
struct Expr{enum class Type{String,Number,Id,Array,Group};Type type;Token at;QString text;QStringList items;};
struct Node{enum class Type{Command,Assignment,For};Type type;Token at;QString name,indexName;QVector<Expr> args;Expr iterable{Expr::Type::Array,{Kind::Eof,"",1,1},{},{}};QVector<Node> body;};
class Parser {QVector<Token> tokens;int pos=0;const Token& peek()const{return tokens[pos];}Token take(){return tokens[pos++];}void expect(Kind k,QString command){if(peek().kind!=k)fail(peek(),command,QStringLiteral("语法错误。"));take();}void nl(){while(peek().kind==Kind::Nl)take();}Expr expr(){const auto t=take();if(t.kind==Kind::String)return {Expr::Type::String,t,t.text,{}};if(t.kind==Kind::Number)return {Expr::Type::Number,t,t.text,{}};if(t.kind==Kind::Id){if(t.text=="group"&&peek().kind==Kind::Lp){take();nl();auto value=take();if(value.kind!=Kind::String)fail(value,"group",QStringLiteral("分组须为字符串名称。"));nl();expect(Kind::Rp,"group");return {Expr::Type::Group,t,value.text,{}};}return {Expr::Type::Id,t,t.text,{}};}if(t.kind==Kind::Lb){QStringList values;nl();while(peek().kind!=Kind::Rb){const auto value=take();if(value.kind!=Kind::String)fail(value,"array",QStringLiteral("数组仅支持字符串。"));values.append(value.text);nl();if(peek().kind!=Kind::Comma)break;take();nl();}expect(Kind::Rb,"array");return {Expr::Type::Array,t,{},values};}fail(t,"expression",QStringLiteral("不支持该表达式。"));}
QVector<Node> program(int depth){QVector<Node> nodes;nl();while(peek().kind!=Kind::Eof&&!(peek().kind==Kind::Id&&peek().text=="end")){const auto t=take();if(t.kind!=Kind::Id)fail(t,t.text,QStringLiteral("需要命令、数组变量或for。"));Node n;n.at=t;n.name=t.text;if(t.text=="for"){if(depth>=4)fail(t,"for",QStringLiteral("循环嵌套超过4层。"));n.type=Node::Type::For;auto v=take();if(v.kind!=Kind::Id)fail(v,"for",QStringLiteral("需要循环变量。"));n.name=v.text;if(peek().kind==Kind::Comma){take();n.indexName=n.name;v=take();if(v.kind!=Kind::Id||v.text==n.indexName)fail(v,"for",QStringLiteral("索引变量和值变量须不同。"));n.name=v.text;}if(peek().kind!=Kind::Id||take().text!="in")fail(peek(),"for",QStringLiteral("需要in。"));n.iterable=expr();expect(Kind::Nl,"for");n.body=program(depth+1);if(peek().kind!=Kind::Id||peek().text!="end")fail(t,"for",QStringLiteral("缺少end。"));take();}else if(peek().kind==Kind::Equals){take();n.type=Node::Type::Assignment;n.iterable=expr();}else{n.type=Node::Type::Command;expect(Kind::Lp,n.name);nl();while(peek().kind!=Kind::Rp){n.args.append(expr());nl();if(peek().kind!=Kind::Comma)break;take();nl();}expect(Kind::Rp,n.name);}nodes.append(n);if(peek().kind!=Kind::Nl&&peek().kind!=Kind::Eof)fail(peek(),n.name,QStringLiteral("每行只能有一个语句。"));nl();}return nodes;}
public:explicit Parser(QVector<Token> t):tokens(std::move(t)){}QVector<Node> parse(){auto result=program(0);if(peek().kind!=Kind::Eof)fail(peek(),"end",QStringLiteral("没有对应for。"));return result;}};
class Compiler {const DslEnvironment& environment;QHash<QString,QVariant> variables;PlotSpec spec;QString identityNamespace;int panelIndex=0,iterations=0,seriesCount=0;Axis side=Axis::Left;bool figureSeen=false;QVariant value(const Expr& e){switch(e.type){case Expr::Type::String:return e.text;case Expr::Type::Number:return e.text.toDouble();case Expr::Type::Array:return e.items;case Expr::Type::Group:if(!environment.groups.contains(e.text))fail(e.at,"group",QStringLiteral("未找到当前分组：")+e.text);return environment.groups.value(e.text);case Expr::Type::Id:if(variables.contains(e.text))return variables.value(e.text);if(e.text=="left"||e.text=="right"||e.text=="auto"||e.text=="on"||e.text=="off")return e.text;fail(e.at,e.text,QStringLiteral("未定义变量。"));}return {};}
QString str(const Expr& e,const QString& command){auto v=value(e);if(v.metaType().id()!=QMetaType::QString)fail(e.at,command,QStringLiteral("参数须为字符串或循环值。"));return v.toString();}double number(const Expr& e,const QString& c){auto v=value(e);if(v.metaType().id()!=QMetaType::Double&&v.metaType().id()!=QMetaType::Int)fail(e.at,c,QStringLiteral("参数须为数字。"));const double result=v.toDouble();if(!std::isfinite(result))fail(e.at,c,QStringLiteral("参数须为有限数。"));return result;}int integer(const Expr& e,const QString& c){const auto n=number(e,c);if(n<0||n>86400||std::floor(n)!=n)fail(e.at,c,QStringLiteral("参数须为非负整数。"));return int(n);}void count(const Node& n,int low,int high){if(n.args.size()<low||n.args.size()>high)fail(n.at,n.name,QStringLiteral("参数数量错误。"));}void layout(const Node& n,int rows,int columns){if(rows<1||columns<1||qint64(rows)*columns>36)fail(n.at,n.name,QStringLiteral("子图数超过36或布局无效。"));if((rows!=spec.rows||columns!=spec.columns)&&seriesCount)fail(n.at,n.name,QStringLiteral("已有曲线后不能改变布局。"));spec.rows=rows;spec.columns=columns;spec.panels.resize(rows*columns);if(panelIndex>=spec.panels.size())panelIndex=0;}void id(const Node& n,const QString& name){if(!environment.telemetryIds.contains(name))fail(n.at,n.name,QStringLiteral("当前数据未提供遥测：")+name);}void run(const QVector<Node>& nodes){for(const auto& n:nodes){if(n.type==Node::Type::Assignment){auto v=value(n.iterable);if(v.metaType().id()!=QMetaType::QStringList)fail(n.at,n.name,QStringLiteral("仅支持字符串数组赋值。"));variables.insert(n.name,v);continue;}if(n.type==Node::Type::For){auto v=value(n.iterable);if(v.metaType().id()!=QMetaType::QStringList)fail(n.at,"for",QStringLiteral("循环需要字符串数组。"));const auto before=variables;const auto list=v.toStringList();for(int i=0;i<list.size();++i){if(++iterations>500)fail(n.at,"for",QStringLiteral("循环展开超过500次。"));variables.insert(n.name,list[i]);if(!n.indexName.isEmpty())variables.insert(n.indexName,i+1);run(n.body);}variables=before;continue;}auto& p=spec.panels[panelIndex];const auto c=n.name;
    if(c=="figure"){count(n,0,1);if(figureSeen||seriesCount)fail(n.at,c,QStringLiteral("仅支持绘图前的一个figure。"));figureSeen=true;if(!n.args.isEmpty())spec.title=str(n.args[0],c);}
    else if(c=="layout"||c=="subplot"){count(n,c=="layout"?2:3,c=="layout"?2:3);const int rows=integer(n.args[0],c),columns=integer(n.args[1],c);if(c=="subplot"&&seriesCount&&(rows!=spec.rows||columns!=spec.columns))fail(n.at,c,QStringLiteral("subplot布局须保持一致。"));layout(n,rows,columns);if(c=="subplot"){const int index=integer(n.args[2],c);if(index<1||index>rows*columns)fail(n.at,c,QStringLiteral("subplot索引从1开始且须在布局内。"));panelIndex=index-1;side=Axis::Left;}}
    else if(c=="left"||c=="right"){count(n,0,0);side=c=="right"?Axis::Right:Axis::Left;}
    else if(c=="xyz"){count(n,3,6);if(!p.series.isEmpty()||!p.xTelemetryId.isEmpty())fail(n.at,c,QStringLiteral("XYZ不能混入时间或XY子图。"));Trajectory3DSpec trajectory;trajectory.xTelemetryId=str(n.args[0],c);trajectory.yTelemetryId=str(n.args[1],c);trajectory.zTelemetryId=str(n.args[2],c);for(const auto& name:{trajectory.xTelemetryId,trajectory.yTelemetryId,trajectory.zTelemetryId})id(n,name);if(n.args.size()>3)trajectory.label=str(n.args[3],c);if(n.args.size()>4){const auto color=str(n.args[4],c);if(!color.isEmpty()){trajectory.color=QColor(color);if(!trajectory.color.isValid())fail(n.at,c,QStringLiteral("颜色须为有效颜色值。"));}}if(n.args.size()>5){const auto flag=str(n.args[5],c);if(flag!="on"&&flag!="off")fail(n.at,c,QStringLiteral("可见性须为on或off。"));trajectory.visible=flag=="on";}if(++seriesCount>200)fail(n.at,c,QStringLiteral("曲线数量超过200。"));p.type=Type::XYZ;p.trajectories3d.append(trajectory);}
    else if(c=="view3d") {
        count(n,3,9);
        if(p.type!=Type::XYZ)fail(n.at,c,QStringLiteral("view3d 只用于 XYZ 子图。"));
        auto& view=p.view3d;
        view.azimuth=number(n.args[0],c);
        view.elevation=number(n.args[1],c);
        view.zoom=number(n.args[2],c);
        if(n.args.size()>3)view.projection=str(n.args[3],c);
        if(n.args.size()>4)view.panX=number(n.args[4],c);
        if(n.args.size()>5)view.panY=number(n.args[5],c);
        if(n.args.size()>6) {
            const auto scale=str(n.args[6],c);
            if(scale!="equal"&&scale!="independent")
                fail(n.at,c,QStringLiteral("三维比例须为 equal 或 independent。"));
            view.equalScale=scale=="equal";
        }
        const auto marker=[&](int index) {
            const auto flag=str(n.args[index],c);
            if(flag!="on"&&flag!="off")fail(n.at,c,QStringLiteral("标记须为 on 或 off。"));
            return flag=="on";
        };
        if(n.args.size()>7)view.showStart=marker(7);
        if(n.args.size()>8)view.showEnd=marker(8);
    }
    else if(c=="tolerance"){count(n,1,1);const auto v=value(n.args[0]);bool okay=false;const QString ticks=v.metaType().id()==QMetaType::QString?v.toString():QString::number(number(n.args[0],c),'f',0);p.toleranceNs=ticks.toLongLong(&okay);if(!okay||p.toleranceNs<0)fail(n.at,c,QStringLiteral("容差须为非负整数纳秒。"));}
    else if(c=="plot"||c=="stairs"||c=="xy"){const bool xy=c=="xy";if(!p.trajectories3d.isEmpty())fail(n.at,c,QStringLiteral("普通曲线不能混入XYZ子图。"));count(n,xy?2:1,xy?7:5);const auto name=str(n.args[xy?1:0],c);id(n,name);if(xy){const auto x=str(n.args[0],c);id(n,x);if(!p.series.isEmpty()&&(p.type!=Type::XY||p.xTelemetryId!=x))fail(n.at,c,QStringLiteral("同一XY子图须共用X，不能混入时间图。"));p.type=Type::XY;p.xTelemetryId=x;}else{if(!p.series.isEmpty()&&p.type==Type::XY)fail(n.at,c,QStringLiteral("时间曲线不能混入XY子图。"));if(p.series.isEmpty())p.type=c=="stairs"?Type::State:Type::Time;}Axis axis=side;if(n.args.size()>(xy?2:1)){const auto a=str(n.args[xy?2:1],c);if(a!="left"&&a!="right")fail(n.at,c,QStringLiteral("轴只能为left或right。"));axis=a=="right"?Axis::Right:Axis::Left;}if(++seriesCount>200)fail(n.at,c,QStringLiteral("曲线数量超过200。"));SeriesSpec s;s.telemetryId=name;s.axis=axis;s.style=c=="stairs"?Style::Stairs:Style::Line;const int extra=xy?3:2;if(n.args.size()>extra)s.label=str(n.args[extra],c);if(n.args.size()>extra+1){const auto color=str(n.args[extra+1],c);if(!color.isEmpty()){s.color=QColor(color);if(!s.color.isValid())fail(n.at,c,QStringLiteral("颜色须为有效颜色值。"));}}if(n.args.size()>extra+2){const auto flag=str(n.args[extra+2],c);if(flag!="on"&&flag!="off")fail(n.at,c,QStringLiteral("可见性须为on或off。"));s.visible=flag=="on";}if(xy&&n.args.size()>extra+3){const auto style=str(n.args[extra+3],c);if(style!="LINE"&&style!="STAIRS")fail(n.at,c,QStringLiteral("样式须为LINE或STAIRS。"));s.style=style=="STAIRS"?Style::Stairs:Style::Line;}p.series.append(s);}
    else if(c=="xlim"||c=="ylim"||c=="zlim"){count(n,1,2);if(c=="zlim"&&p.type!=Type::XYZ)fail(n.at,c,QStringLiteral("zlim只用于XYZ子图。"));auto& a=c=="zlim"?p.zAxis:c=="xlim"?p.xAxis:side==Axis::Right?p.rightAxis:p.leftAxis;if(n.args.size()==1){if(str(n.args[0],c)!="auto")fail(n.at,c,QStringLiteral("单参数须为auto。"));a.automatic=true;}else{a.minimum=number(n.args[0],c);a.maximum=number(n.args[1],c);if(a.minimum>=a.maximum)fail(n.at,c,QStringLiteral("最小值须小于最大值。"));a.automatic=false;}}
    else if(c=="title"||c=="xlabel"||c=="ylabel"||c=="zlabel"){count(n,1,1);auto text=str(n.args[0],c);if(c=="title")p.title=text;else if(c=="xlabel")p.xAxis.label=text;else if(c=="zlabel"){if(p.type!=Type::XYZ)fail(n.at,c,QStringLiteral("zlabel只用于XYZ子图。"));p.zAxis.label=text;}else(side==Axis::Right?p.rightAxis:p.leftAxis).label=text;}
    else if(c=="legend"||c=="grid"){count(n,1,1);const auto v=str(n.args[0],c);if(v!="on"&&v!="off")fail(n.at,c,QStringLiteral("参数只能为on或off。"));(c=="legend"?p.legend:p.grid)=v=="on";}
    else if(c=="value"||c=="xvalue"||c=="xyzvalues"){count(n,c=="xyzvalues"?3:1,c=="xyzvalues"?3:1);auto mode=[&](int i){const auto m=str(n.args[i],c);if(m!="raw"&&m!="decoded")fail(n.at,c,QStringLiteral("取值方式须为raw或decoded。"));return m;};if(c=="xvalue")p.xValueMode=mode(0);else if(c=="xyzvalues"){if(p.trajectories3d.isEmpty())fail(n.at,c,QStringLiteral("请先定义XYZ轨迹。"));auto& t=p.trajectories3d.last();t.xValueMode=mode(0);t.yValueMode=mode(1);t.zValueMode=mode(2);}else{if(p.series.isEmpty())fail(n.at,c,QStringLiteral("请先定义曲线。"));p.series.last().valueMode=mode(0);}}
    else if(c=="linewidth"){count(n,1,1);const double width=number(n.args[0],c);if(width<=0)fail(n.at,c,QStringLiteral("线宽须大于0。"));if(p.type==Type::XYZ){if(p.trajectories3d.isEmpty())fail(n.at,c,QStringLiteral("请先定义轨迹。"));p.trajectories3d.last().lineWidth=width;}else{if(p.series.isEmpty())fail(n.at,c,QStringLiteral("请先定义曲线。"));p.series.last().lineWidth=width;}}
    else if(c=="penstyle"){count(n,1,1);if(p.series.isEmpty())fail(n.at,c,QStringLiteral("请先定义曲线。"));LinePattern pattern;if(!linePatternFromName(str(n.args[0],c).toUpper(),&pattern))fail(n.at,c,QStringLiteral("笔画样式须为SOLID、DASH、DASHDOT或DOT。"));p.series.last().linePattern=pattern;}
    else if(c=="identityspace"){count(n,1,1);identityNamespace=str(n.args[0],c);if(identityNamespace.isEmpty())fail(n.at,c,QStringLiteral("身份命名空间不能为空。"));}
    else if(c=="panelid"||c=="seriesid"||c=="trajectoryid"){count(n,1,1);const auto identity=str(n.args[0],c);if(identity.isEmpty())fail(n.at,c,QStringLiteral("引用身份不能为空。"));if(c=="panelid")p.id=identity;else if(c=="seriesid"){if(p.series.isEmpty())fail(n.at,c,QStringLiteral("请先定义曲线。"));p.series.last().id=identity;}else{if(p.trajectories3d.isEmpty())fail(n.at,c,QStringLiteral("请先定义三维轨迹。"));p.trajectories3d.last().id=identity;}}
    else if(c=="type"){count(n,1,1);const auto type=str(n.args[0],c);if(type!="TIME"&&type!="STATE"&&type!="XY"&&type!="XYZ")fail(n.at,c,QStringLiteral("未知图形类型。"));p.type=type=="XYZ"?Type::XYZ:type=="XY"?Type::XY:type=="STATE"?Type::State:Type::Time;}
    else if(c=="window"){count(n,1,1);spec.windowSeconds=integer(n.args[0],c);if(!spec.windowSeconds)fail(n.at,c,QStringLiteral("时间窗口须大于0。"));}
    else fail(n.at,c,QStringLiteral("不支持的绘图命令。"));
}}public:explicit Compiler(const DslEnvironment& env):environment(env){spec.panels.resize(1);}PlotSpec compile(const QVector<Node>& n){run(n);if(!identityNamespace.isEmpty())for(int pi=0;pi<spec.panels.size();++pi){auto& p=spec.panels[pi];p.id=identityNamespace+":"+(p.id.isEmpty()?QString("dsl-panel-%1").arg(pi+1):p.id);for(int i=0;i<p.series.size();++i)p.series[i].id=identityNamespace+":"+(p.series[i].id.isEmpty()?QString("dsl-series-%1-%2").arg(pi+1).arg(i+1):p.series[i].id);for(int i=0;i<p.trajectories3d.size();++i)p.trajectories3d[i].id=identityNamespace+":"+(p.trajectories3d[i].id.isEmpty()?QString("dsl-trajectory-%1-%2").arg(pi+1).arg(i+1):p.trajectories3d[i].id);}QString error;if(!validate(spec,&error))fail({Kind::Id,"figure",1,1},"figure",error);return spec;}};
QString quoted(QString text){text.replace('\\',"\\\\");text.replace('"',"\\\"");text.replace('\n',"\\n");return '"'+text+'"';}
}
DslResult compileDsl(const QString& source,const DslEnvironment& env){try{Parser parser(tokenize(source));Compiler compiler(env);auto spec=compiler.compile(parser.parse());for(int p=0;p<spec.panels.size();++p){if(spec.panels[p].id.isEmpty())spec.panels[p].id=QString("dsl-panel-%1").arg(p+1);for(int i=0;i<spec.panels[p].series.size();++i)if(spec.panels[p].series[i].id.isEmpty())spec.panels[p].series[i].id=QString("dsl-series-%1-%2").arg(p+1).arg(i+1);for(int i=0;i<spec.panels[p].trajectories3d.size();++i)if(spec.panels[p].trajectories3d[i].id.isEmpty())spec.panels[p].trajectories3d[i].id=QString("dsl-trajectory-%1-%2").arg(p+1).arg(i+1);}return {spec,{}};}catch(const DslError& error){return {{},error};}}
QString equivalentDsl(const PlotSpec& input)
{
    PlotSpec spec;QString error;if(!fromJson(toJson(input),&spec,&error))return {};
    QStringList lines{QStringLiteral("figure(%1)").arg(quoted(spec.title)),
        QStringLiteral("layout(%1,%2)").arg(spec.rows).arg(spec.columns),
        QStringLiteral("window(%1)").arg(spec.windowSeconds)};
    for(int i=0;i<spec.panels.size();++i) {
        const auto& p=spec.panels[i];
        lines<<QStringLiteral("subplot(%1,%2,%3)").arg(spec.rows).arg(spec.columns).arg(i+1)
             <<QStringLiteral("title(%1)").arg(quoted(p.title))
             <<QStringLiteral("xlabel(%1)").arg(quoted(p.xAxis.label));
        lines<<QStringLiteral("panelid(%1)").arg(quoted(p.id));
        if(p.type==Type::XYZ) {
            for(const auto& t:p.trajectories3d) {
                lines<<QStringLiteral("xyz(%1,%2,%3,%4,%5,%6)").arg(quoted(t.xTelemetryId),
                    quoted(t.yTelemetryId),quoted(t.zTelemetryId),quoted(t.label),
                    quoted(t.color.isValid()?t.color.name(t.color.alpha()<255?QColor::HexArgb:QColor::HexRgb):QString{}),
                    t.visible?QString("on"):QString("off"));
                lines<<QStringLiteral("trajectoryid(%1)").arg(quoted(t.id));if(t.lineWidth!=Trajectory3DSpec{}.lineWidth)lines<<QStringLiteral("linewidth(%1)").arg(t.lineWidth,0,'g',17);
                if(t.xValueMode!="decoded"||t.yValueMode!="decoded"||t.zValueMode!="decoded")
                    lines<<QStringLiteral("xyzvalues(%1,%2,%3)").arg(quoted(t.xValueMode),quoted(t.yValueMode),quoted(t.zValueMode));
            }
            const auto& view=p.view3d;
            auto camera=QStringLiteral("view3d(%1,%2,%3,%4").arg(view.azimuth,0,'g',17)
                .arg(view.elevation,0,'g',17).arg(view.zoom,0,'g',17).arg(quoted(view.projection));
            if(view.panX!=0||view.panY!=0||view.equalScale||!view.showStart||!view.showEnd)
                camera+=QStringLiteral(",%1,%2,\"%3\",%4,%5").arg(view.panX,0,'g',17).arg(view.panY,0,'g',17)
                    .arg(view.equalScale?"equal":"independent",view.showStart?"on":"off",view.showEnd?"on":"off");
            lines<<camera+')'<<QStringLiteral("zlabel(%1)").arg(quoted(p.zAxis.label));
            if(!p.zAxis.automatic)lines<<QStringLiteral("zlim(%1,%2)").arg(p.zAxis.minimum,0,'g',17).arg(p.zAxis.maximum,0,'g',17);
        } else for(const auto& series:p.series) {
            const auto side=series.axis==Axis::Right?"right":"left";
            QString statement=p.type==Type::XY
                ?QStringLiteral("xy(%1,%2,%3)").arg(quoted(p.xTelemetryId),quoted(series.telemetryId),side)
                :QStringLiteral("%1(%2,%3)").arg(series.style==Style::Stairs?"stairs":"plot",quoted(series.telemetryId),side);
            if(!series.label.isEmpty()||series.color.isValid()||!series.visible||(p.type==Type::XY&&series.style==Style::Stairs)) {
                statement.chop(1);
                statement+=','+quoted(series.label)+','+quoted(series.color.isValid()?series.color.name(series.color.alpha()<255?QColor::HexArgb:QColor::HexRgb):QString{})
                    +','+(series.visible?QString("on"):QString("off"));
                if(p.type==Type::XY&&series.style==Style::Stairs)statement+=','+quoted(QString("STAIRS"));
                statement+=')';
            }
            lines<<statement<<QStringLiteral("seriesid(%1)").arg(quoted(series.id));if(series.lineWidth!=SeriesSpec{}.lineWidth)lines<<QStringLiteral("linewidth(%1)").arg(series.lineWidth,0,'g',17);if(series.linePattern!=LinePattern::Solid)lines<<QStringLiteral("penstyle(%1)").arg(quoted(linePatternName(series.linePattern)));if(series.valueMode!="decoded")lines<<QStringLiteral("value(%1)").arg(quoted(series.valueMode));
        }
        lines<<QStringLiteral("type(%1)").arg(quoted(p.type==Type::XYZ?QString("XYZ"):p.type==Type::XY?QString("XY"):p.type==Type::State?QString("STATE"):QString("TIME")));
        for(const auto pair:{qMakePair(QString("left"),p.leftAxis),qMakePair(QString("right"),p.rightAxis)}) {
            lines<<pair.first+"()"<<QStringLiteral("ylabel(%1)").arg(quoted(pair.second.label));
            if(!pair.second.automatic)lines<<QStringLiteral("ylim(%1,%2)").arg(pair.second.minimum,0,'g',17).arg(pair.second.maximum,0,'g',17);
        }
        if(p.xValueMode!="decoded")lines<<QStringLiteral("xvalue(%1)").arg(quoted(p.xValueMode));
        if(!p.xAxis.automatic)lines<<QStringLiteral("xlim(%1,%2)").arg(p.xAxis.minimum,0,'g',17).arg(p.xAxis.maximum,0,'g',17);
        if(p.toleranceNs)lines<<QStringLiteral("tolerance(%1)").arg(quoted(QString::number(p.toleranceNs)));
        lines<<QStringLiteral("legend(%1)").arg(p.legend?"on":"off")<<QStringLiteral("grid(%1)").arg(p.grid?"on":"off");
    }
    return lines.join('\n')+'\n';
}
}
