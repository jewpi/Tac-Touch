"""Static design artwork generator, not a sensor application.

No serial I/O, device commands, live data, or app framework dependencies.
Every plotted sample and event is synthetic. Windows Malgun Gothic + Pillow.
"""
from pathlib import Path
import math
import json
from PIL import Image, ImageDraw, ImageFont, PngImagePlugin

ROOT = Path(__file__).resolve().parent
W, H, SCALE = 1600, 1000, 2
FONTS = Path('C:/Windows/Fonts')
PALETTES = {
    'light': dict(bg='#F1F4F6', surface='#FFFFFF', chrome='#E6ECEF', ink='#172E3D', muted='#526572', line='#CCD6DC', accent='#006C82', accentbg='#E6F3F6', dx='#006C82', dy='#A25200', warning='#875000', warningbg='#FFF2D9', disabled='#5C6870', disabledbg='#E4E9EC'),
    'dark': dict(bg='#101D28', surface='#172B39', chrome='#0C1720', ink='#F4F7FA', muted='#B3C6D1', line='#38505F', accent='#72D7E9', accentbg='#253E4E', dx='#72D7E9', dy='#FFC276', warning='#FFD28C', warningbg='#3D3020', disabled='#BCC7CD', disabledbg='#2A3B47'),
}

class Canvas:
    def __init__(self, theme='light', size=(W, H)):
        self.p = PALETTES[theme]
        self.w, self.h = size
        self.im = Image.new('RGB', (self.w*SCALE, self.h*SCALE), self.p['bg'])
        self.d = ImageDraw.Draw(self.im)
        self.fonts = {}
        self.bounds = []

    def font(self, n, bold=False):
        key = (n, bold)
        if key not in self.fonts:
            self.fonts[key] = ImageFont.truetype(str(FONTS/('malgunbd.ttf' if bold else 'malgun.ttf')), int(n*SCALE))
        return self.fonts[key]

    def rect(self, box, fill='surface', outline=None, radius=0, width=1):
        b = tuple(int(v*SCALE) for v in box)
        kw = dict(fill=self.p.get(fill, fill), outline=self.p.get(outline, outline), width=int(width*SCALE))
        if radius:
            self.d.rounded_rectangle(b, radius=int(radius*SCALE), **kw)
        else:
            self.d.rectangle(b, **kw)

    def line(self, pts, fill='line', width=1):
        self.d.line([(int(x*SCALE),int(y*SCALE)) for x,y in pts], fill=self.p.get(fill,fill), width=int(width*SCALE))

    def text(self, x, y, s, n=16, fill='ink', bold=False, maxw=None):
        f = self.font(n,bold)
        box = self.d.textbbox((x*SCALE,y*SCALE),s,font=f,anchor='lt')
        self.bounds.append(dict(text=s, x=x, y=y, width=(box[2]-box[0])/SCALE, height=(box[3]-box[1])/SCALE, maxw=maxw))
        self.d.text((x*SCALE,y*SCALE),s,font=f,fill=self.p.get(fill,fill),anchor='lt')

    def button(self,x,y,w,label,kind='normal',focus=False,h=38):
        bg = 'accent' if kind=='primary' else 'disabledbg' if kind=='disabled' else 'surface'
        ink = 'surface' if kind=='primary' else 'disabled' if kind=='disabled' else 'ink'
        self.rect((x,y,x+w,y+h),bg,'line' if kind=='normal' else None,4)
        f=self.font(15,kind=='primary')
        tw=self.d.textlength(label,font=f)/SCALE
        self.text(x+(w-tw)/2,y+10,label,15,ink,kind=='primary',maxw=w-12)
        if focus:
            self.rect((x-3,y-3,x+w+3,y+h+3),None,'accent',6,2)

    def header(self,title,active,theme='light', replay=False):
        self.rect((0,0,W,35),'chrome')
        self.text(20,9,'택로봇  ·  촉각 센서 PC 앱  /  디자인 시안',13)
        self.line([(1464,18),(1478,18)],'muted')
        self.rect((1510,11,1522,24),None,'muted')
        self.line([(1560,12),(1572,24)],'muted')
        self.line([(1572,12),(1560,24)],'muted')
        self.rect((0,35,W,100),'surface')
        self.text(24,53,title,25,bold=True)
        for x,t in [(565,'관측'),(679,'실험 비교'),(819,'시연'),(925,'연결·설정')]:
            self.text(x,61,t,17,'accent' if t==active else 'muted',t==active)
            if t==active: self.line([(x,97),(x+len(t)*17+6,97)],'accent',3)
        self.text(1240,64,'최종 디자인 · 프레임워크 미정',14,'muted')
        self.rect((0,100,W,136),'warningbg')
        self.text(24,109,'합성 시안  ·  모든 수치·파형·포트·기록 상태는 예시입니다. 실장비는 연결하지 않았습니다.',15,'warning',True)
        self.text(24,969,'디자인 검토용 정적 이미지  ·  앱 실행·성능·장비 검증 결과가 아닙니다.',13,'muted')
        self.text(1277,969,'2026-10-12',13,'muted')

    def save(self,name):
        info=PngImagePlugin.PngInfo()
        info.add_text('Description','Static UI diagram. All numerical values, waveforms and states are synthetic. No hardware connected.')
        info.add_text('Provenance','Procedurally drawn by render_design.py with Pillow; no generated or sourced raster assets.')
        self.im.resize((self.w,self.h),Image.Resampling.LANCZOS).save(ROOT/name,pnginfo=info)
        return self.im.resize((self.w,self.h),Image.Resampling.LANCZOS)

def signal(t,phase=0,variant=0):
    pulse = math.exp(-((t-(5.1+variant*.3))/.58)**2)*34
    return math.sin(t*2.1+phase)*12 + math.sin(t*8.1+phase)*2 + pulse

def chart(c,box,gaps=(),variant=0,field='motion',legend=True,replay=False):
    x,y,w,h=box
    c.rect((x,y,x+w,y+h),'surface')
    small=h<110
    motion=field in ('motion','dx')
    x0,y0,x1,y1=(x+12,y+5,x+w-12,y+h-9) if small else (x+58,y+43,x+w-24,y+h-39)
    lim=64 if motion else 255
    vals=[] if small else [64,32,0,-32] if motion else [255,170,85,0]
    def py(v): return y0+(lim-v)/(128 if motion else 255)*(y1-y0)
    for v in vals:
        yy=py(v); c.line([(x0,yy),(x1,yy)],'line')
        c.text(x+12,yy-8,str(v),12,'muted')
    for t in ([] if small else [0,2,4,6,8,10]):
        xx=x0+t/10*(x1-x0); c.line([(xx,y0),(xx,y1)],'line')
        c.text(xx-8,y1+10,str(t*1000),12,'muted')
    if not small:
        c.text(x+14,y+12,'counts' if motion else 'raw · 0–255',13,'muted')
        c.text(x+w-196,y+h-18,'상대 시간 (ms)' if replay else '스캔 시작 기준 경과 (ms)',12,'muted')
    for a,b in gaps:
        gx=x0+a/10*(x1-x0); gw=(b-a)/10*(x1-x0)
        c.rect((gx,y0,gx+gw,y1),'warningbg')
        if gw>50 and not small:
            c.text(gx+6,y0+8,'빈 구간',12,'warning')
    if motion:
        if legend:
            c.line([(x+110,y+18),(x+142,y+18)],'dx',2); c.text(x+151,y+11,'dx 실선',13,'dx')
            for j in range(3): c.line([(x+249+j*10,y+18),(x+255+j*10,y+18)],'dy',2)
            c.text(x+286,y+11,'dy 점선',13,'dy')
        fields=[(0,'dx')] if field=='dx' else [(0,'dx'),(1,'dy')]
    else: fields=[(0,'dx')]
    for k,col in fields:
        prev=None
        for i in range(501):
            t=i/50
            if any(a<=t<=b for a,b in gaps): prev=None; continue
            if motion: v=signal(t,k*1.1,variant)*(1 if k==0 else -.47)
            else: v={'IQA':52,'frame_avg':104,'shutter':68}.get(field,70)+9*math.sin(t*1.4+variant)
            pt=(x0+t/10*(x1-x0),py(v))
            if prev and (k==0 or i%7<4): c.line([prev,pt],col,2)
            prev=pt

def a_observe():
    c=Canvas(); c.header('A  관측 콘솔','관측')
    c.rect((20,151,1580,215),'surface','line')
    c.text(36,165,'수집 중 · 합성 상태',17,'accent',True)
    c.text(36,191,'4채널 / 21열 · 순차 취득',14,'muted')
    c.text(336,165,'스캔률 — 실장비 미측정',16,bold=True)
    c.text(336,191,'100 scans/s는 목표',14,'muted')
    c.text(667,165,'로컬 기록 중 · 합성 상태',16,bold=True)
    c.text(667,191,'synthetic-run-01.csv',14,'muted')
    c.button(1040,164,166,'표시 일시정지')
    c.button(1218,164,150,'PC 수집 종료')
    c.button(1380,164,180,'기록 종료')
    c.rect((20,231,292,746),'surface','line')
    c.text(36,249,'논리 채널',19,bold=True)
    c.text(36,281,'물리 위치·축 방향 미확인',13,'muted')
    for i,dx,dy in [(0,'+18','-7'),(1,'+11','-2'),(2,'—','—'),(3,'-6','+4')]:
        yy=314+i*96
        c.rect((30,yy,282,yy+82),'accentbg' if i==2 else 'surface','accent' if i==2 else 'line',4)
        c.text(44,yy+11,f'CH{i}',20,'accent' if i==2 else 'ink',True)
        c.text(111,yy+15,'통신 오류 의심' if i==2 else '형식 수신 · 합성',13,'warning' if i==2 else 'muted',i==2)
        c.text(44,yy+48,f'dx {dx}   dy {dy} counts',15)
    c.text(36,714,'단일 센서 모드에서는 1행',13,'muted')
    c.rect((308,231,1190,572),'surface','line')
    c.text(327,249,'CH2  상대 이동량',20,bold=True)
    c.text(853,256,'통신 오류 의심 구간 → 분석 제외',14,'warning')
    chart(c,(320,282,858,278),[(7.1,7.7),(9.3,10)])
    c.rect((308,588,1190,746),'surface','line')
    c.text(327,605,'CH2  원시값 추세  (0–255 raw)',17,bold=True)
    for j,f in enumerate(['IQA','frame_avg','shutter']):
        xx=320+j*286
        c.text(xx+12,634,f+' — raw',14,bold=True)
        chart(c,(xx,659,276,76),[(7.1,7.7),(9.3,10)],field=f,legend=False)
    c.rect((1206,231,1580,746),'surface','line')
    c.text(1224,249,'연결과 장치',19,bold=True)
    c.text(1224,285,'포트 · 합성 예시',14,'muted')
    c.button(1224,309,169,'COM7',focus=True)
    c.button(1405,309,155,'포트 다시 찾기')
    c.text(1224,362,'921600 baud · 제공 코드 설정',14,'muted')
    c.text(1224,397,'진단 원문 보기',16,'accent',True)
    c.line([(1224,433),(1560,433)])
    c.text(1224,453,'미끄러짐 판정',16,bold=True)
    c.text(1224,485,'미연동 · 판정 결과 없음',15,'muted')
    c.text(1224,525,'그리퍼 제어 / ACK',16,bold=True)
    c.text(1224,557,'미연동 · 실제 장치 상태 미확인',15,'muted')
    c.button(1224,591,162,'그리퍼 구동',kind='disabled')
    c.button(1398,591,162,'장치 정지',kind='disabled')
    c.text(1224,651,'PC 수집 종료 ≠ 장치 정지',15,'warning',True)
    c.text(1224,686,'표시 일시정지는 수집·기록을 유지',14,'muted')
    c.rect((20,762,1580,950),'surface','line')
    c.text(38,780,'진단과 원문  ·  합성 이벤트',18,bold=True)
    c.text(1190,787,'원문 보존 / CH2 분석 제외',14,'warning')
    c.rect((38,818,1560,850),'chrome')
    for xx,s in [(48,'보드 time_ms'),(221,'대상'),(333,'내용'),(1040,'처리')]:c.text(xx,828,s,13,'muted')
    for yy,time,txt in [(865,'12480','(dx,dy,frame_avg,shutter,iqa) = (0,0,0,0,255)'),(910,'11780','다른 채널의 유효 형식 행은 계속 표시')]:
        c.text(48,yy,time,15); c.text(221,yy,'CH2' if yy==865 else '전체',15)
        c.text(333,yy,txt,15)
        c.text(1040,yy,'통신 오류 의심 · 그래프 빈 구간' if yy==865 else '수집·기록 상태는 별도 유지',15,'warning' if yy==865 else 'muted')
    return c

def b_compare():
    c=Canvas(); c.header('B  실험 비교','실험 비교',replay=True)
    c.rect((20,151,1580,209),'accentbg')
    c.text(38,168,'기록 재생  ·  장치 명령 차단',18,'accent',True)
    c.text(459,173,'COM 연결 안 함 · 수집 꺼짐 · 기록 꺼짐',15,'muted')
    c.button(1075,161,144,'재생 일시정지')
    c.button(1231,161,112,'1.0×')
    c.button(1355,161,205,'기록 파일 열기')
    c.rect((20,225,287,950),'surface','line')
    c.text(38,245,'기록 목록',20,bold=True)
    c.text(38,285,'두 기록 모두 합성 데이터',14,'warning')
    for i in range(2):
        yy=324+i*158
        c.rect((32,yy,275,yy+134),'accentbg' if i==0 else 'surface','accent' if i==0 else 'line',4)
        c.text(46,yy+13,f'기록 {"A" if i==0 else "B"}',20,bold=True)
        c.text(46,yy+47,f'synthetic-run-0{i+1}.csv',14,'muted')
        c.text(46,yy+76,'4채널 · 21열 · 10초 예시',14,'muted')
        c.text(46,yy+103,'오류 의심 구간 포함',13,'warning')
    c.text(38,661,'비교 조건',17,bold=True)
    c.text(38,703,'필드   dx (counts)',15)
    c.text(38,742,'채널   CH0',15)
    c.text(38,781,'정렬   각 기록 시작 = 0 ms',15)
    c.text(38,830,'두 기록은 동시 측정이 아님',14,'warning')
    c.text(38,866,'수동 정렬값은 메타데이터로 저장',13,'muted')
    c.text(38,914,'실험 조건·라벨은 사용자 입력',13,'muted')
    c.rect((303,225,1580,671),'surface','line')
    c.text(325,245,'같은 축에서 상대 이동량 비교',20,bold=True)
    c.text(1210,252,'원시 dx · 힘으로 해석하지 않음',14,'muted')
    for j in range(2):
        yy=291+j*181
        c.text(325,yy+3,'기록 A' if j==0 else '기록 B',16,'accent' if j==0 else 'dy',True)
        # Same limits and the same explicit elapsed time axis for both runs.
        chart(c,(406,yy,1154,172),[(7.1,7.7)] if j==0 else [(6.7,7.0)],variant=j,field='dx',legend=False,replay=True)
        cursor_x=406+58+(1154-58-24)*.5
        c.line([(cursor_x,yy+43),(cursor_x,yy+133)],'muted',1)
        c.text(cursor_x+5,yy+17,'5000 ms',12,'muted')
    c.rect((303,687,1060,950),'surface','line')
    c.text(325,707,'커서의 원시값',18,bold=True)
    c.text(777,714,'상대 5000 ms · 합성',14,'muted')
    c.rect((325,749,1038,782),'chrome')
    for xx,s in [(338,'기록'),(477,'dx'),(579,'dy'),(678,'IQA'),(799,'frame_avg'),(939,'shutter')]:c.text(xx,759,s,13,'muted')
    for yy,label,vals in [(802,'A',(str(round(signal(5))),str(round(signal(5,1.1)*-.47)),'52','104','68')),(846,'B',(str(round(signal(5,variant=1))),str(round(signal(5,1.1,1)*-.47)),'49','107','71'))]:
        c.text(338,yy,label,16,bold=True)
        for xx,v in zip([477,579,678,799,939],vals):c.text(xx,yy,v,16)
    c.text(325,899,'dx/dy: counts  ·  IQA/frame_avg/shutter: raw  ·  품질 기준 미설정',14,'muted')
    c.rect((1076,687,1580,950),'surface','line')
    c.text(1098,707,'수동 메모와 결측',18,bold=True)
    c.text(1098,752,'A  5100 ms  /  동작 메모 예시',15)
    c.text(1098,787,'B  5400 ms  /  동작 메모 예시',15)
    c.text(1098,830,'통신 오류 의심 구간은 분석에서 제외',14,'warning')
    c.text(1098,865,'수동 메모 ≠ 미끄러짐 정답 라벨',14,'muted')
    c.button(1098,899,184,'그리퍼 구동',kind='disabled')
    c.text(1295,911,'제어 / ACK 미연동',14,'muted')
    return c

def c_present():
    c=Canvas('dark'); c.header('C  시연 뷰','시연',theme='dark',replay=True)
    c.rect((24,156,1576,224),'surface')
    c.text(44,174,'기록 재생 · 합성 데이터',24,'accent',True)
    c.text(545,180,'관측 신호: 상대 이동량 counts',18)
    c.text(1093,181,'장치 명령 차단 · 실장비 미연결',17,'muted')
    c.rect((24,242,410,826),'surface')
    c.text(46,265,'논리 채널',23,bold=True)
    c.text(46,311,'물리 위치·축 방향 미확인',15,'muted')
    for i,vals in [(0,f'dx {round(signal(10)):+d}  /  dy {round(signal(10,1.1)*-.47):+d}'),(1,'dx +11  /  dy -2'),(2,'통신 오류 의심'),(3,'dx -6  /  dy +4')]:
        yy=363+i*98
        c.line([(46,yy+78),(388,yy+78)])
        c.text(46,yy,f'CH{i}',24,'accent' if i==0 else 'ink',True)
        c.text(126,yy+4,vals,21,'warning' if i==2 else 'ink')
        c.text(126,yy+40,'분석 제외 · 빈 구간' if i==2 else 'counts · 합성 예시',14,'muted')
    c.rect((430,242,1576,650),'surface')
    c.text(454,264,'CH0  움직임을 크게 관측',25,bold=True)
    c.text(1125,275,'미끄러짐 판정 미연동',18,'warning')
    chart(c,(448,309,1110,326),gaps=[(7.1,7.7)],replay=True)
    c.rect((430,669,1576,826),'surface')
    c.text(454,690,'센서 관측',20,bold=True)
    c.text(454,729,'counts / raw',21,'accent',True)
    c.text(454,775,'수신 형식과 값만 표현',16,'muted')
    c.line([(788,692),(788,804)])
    c.text(814,690,'미끄러짐 판정',20,bold=True)
    c.text(814,729,'미연동',23,'muted',True)
    c.text(814,775,'움직임만으로 확정하지 않음',16,'muted')
    c.line([(1167,692),(1167,804)])
    c.text(1193,690,'그리퍼 제어 / ACK',20,bold=True)
    c.text(1193,729,'미연동',23,'muted',True)
    c.button(1370,726,180,'장치 구동',kind='disabled',h=40)
    c.text(1193,775,'명령·실제 상태 확인 없음',16,'muted')
    c.rect((24,846,1576,947),'chrome')
    c.button(44,874,183,'재생 다시 시작')
    c.text(255,882,'00:10 / 00:10  ·  합성 기록',19)
    c.text(711,867,'100 scans/s는 목표 · 실효 성능 미측정',17,'muted')
    c.text(711,906,'힘·압력·mm·품질 백분율은 현재 입력에 없습니다.',17,'muted')
    c.button(1380,874,176,'관측 화면으로')
    return c

def states():
    c=Canvas(size=(1600,1100))
    c.text(36,28,'상태와 중단 동작의 의미',30,bold=True)
    c.text(36,81,'정적 상태 설계  ·  모든 상태 예시는 합성  ·  작동 검증 전',17,'warning')
    entries=[
        ('미연결 / 연결 대기','포트 연결을 센서 정상으로 해석하지 않는다.','포트 선택 → 헤더 확인 → 프로필 확인. 기록·제어 비활성.'),
        ('통신 오류 의심','대체값 (0,0,0,0,255); IQA=255 단독 판단 금지.','채널별 분석 제외·원문 보존. 파형을 0으로 연결하지 않는다.'),
        ('수신 간격 증가','최근 수신 경과를 표시하고 오래된 값에는 시각을 붙인다.','원인·정확한 유실 수·재초기화를 확정하지 않는다.'),
        ('기록 쓰기 실패','기록 중 → 기록 실패. 마지막 저장 시점·경로를 보여준다.','수집·표시는 계속. 다른 경로로 새 기록 시작; 빈 시간 명시.'),
        ('표시 일시정지','파형 화면만 고정. 수집·기록과 수신 상태는 계속 갱신.','표시 재개 또는 최신으로 이동. 데이터 처리 정지로 쓰지 않는다.'),
        ('PC 수집 종료 / 기록 종료','PC 수집 종료: PC 수신 처리 종료. 보드·모터 정지 아님.','기록 종료: 파일 쓰기 종료. 수집·표시 상태와 별도.'),
        ('기록 재생 / 장치 정지','재생은 기록 데이터만 읽고 장치 명령을 차단한다.','장치 정지: 명령·ACK 프로토콜 없음 → 미연동·비활성.'),
    ]
    for i,(title,one,two) in enumerate(entries):
        y=133+i*126
        c.rect((36,y,1564,y+110),'surface','line')
        c.text(57,y+20,title,19,bold=True)
        c.text(511,y+22,one,17)
        c.text(511,y+62,two,16,'muted')
    c.text(36,1047,'시간축: 보드 스캔 시작 time_ms / 호스트 수신 시각 / 재생 경과를 구분. 최종 규칙·수치는 후속 구현에서 검증.',16,'muted')
    return c

def compact():
    c=Canvas(size=(1024,768))
    c.rect((0,0,1024,34),'chrome'); c.text(18,8,'택로봇 PC 앱 · 창 축소 배치 검토',14)
    c.text(20,53,'관측 콘솔',24,bold=True)
    c.text(653,62,'합성 시안 · 장비 미연결',15,'warning',True)
    c.rect((20,96,1004,141),'accentbg'); c.text(34,109,'수집 중 · 합성  |  기록 중 · 합성  |  4채널 순차  |  스캔률 — 미측정',15)
    c.button(20,155,156,'표시 일시정지');c.button(190,155,153,'PC 수집 종료');c.button(357,155,142,'기록 종료');c.button(834,155,170,'연결·설정 열기')
    for i in range(4):
        xx=20+i*248
        c.rect((xx,209,xx+237,268),'surface','accent' if i==2 else 'line',4)
        c.text(xx+12,225,f'CH{i}',19,bold=True)
        c.text(xx+76,229,'오류 의심' if i==2 else '형식 수신 · 합성',14,'warning' if i==2 else 'muted')
    c.rect((20,284,1004,567),'surface','line');c.text(38,303,'CH2 상대 이동량 · counts',20,bold=True)
    chart(c,(32,337,960,217),[(7.1,7.7),(9.3,10)])
    c.rect((20,583,1004,704),'surface','line');c.text(38,601,'상세 원시값 / 진단',17,bold=True)
    c.text(38,643,'CH2 대체값 (0,0,0,0,255) · 원문 보존 / 분석 제외',16,'warning')
    c.text(650,647,'제어·ACK 미연동',16,'muted')
    c.text(20,729,'1024×768 논리 크기 제안 · 창 조절·DPI 동작 검증 아님 · 설정은 별도 패널로',14,'muted')
    return c

def overview(imgs):
    c=Canvas(size=(1800,1110))
    c.text(32,27,'촉각 센서 PC 앱  ·  시안 3종 비교',32,bold=True)
    c.text(32,81,'A 관측 콘솔을 기본 화면으로 추천합니다. B는 반복 실험, C는 발표용 보조 화면입니다.',19)
    c.text(32,117,'모든 화면은 합성 시안 / 장비 미연결. 최종 선택·프레임워크·구현은 미정입니다.',16,'warning')
    data=[('A  관측 콘솔','연결과 원시 신호를 함께 확인','채널 오류를 빠르게 찾는 연구·진단용','장점  상태·기록·진단을 같은 창에','한계  발표에는 정보량이 많음'),('B  실험 비교','두 기록을 같은 축에서 비교','조건을 바꿔 반복한 실험의 사후 검토','장점  원시값·메모·결측 비교가 쉬움','한계  현장 연결 진단에는 한 단계 추가'),('C  시연 뷰','파형과 미연동 상태를 크게 표시','어두운 발표 공간·보조 모니터용 가정','장점  관객이 현재 입력과 한계를 읽기 쉬움','한계  작은 원시 필드·세부 진단을 생략')]
    for i,im in enumerate(imgs):
        x=32+i*590
        c.text(x,177,data[i][0],25,bold=True)
        c.text(x,221,data[i][1],18,'accent',True)
        thumb=im.resize((558*SCALE,349*SCALE),Image.Resampling.LANCZOS)
        c.im.paste(thumb,(x*SCALE,261*SCALE))
        for j,s in enumerate(data[i][2:]):c.text(x,639+j*45,s,16,'muted' if j!=1 else 'ink')
    c.line([(32,819),(1768,819)])
    c.text(32,849,'공통 설계',23,bold=True)
    c.text(32,896,'dx/dy = counts  ·  IQA/frame_avg/shutter = raw  ·  4채널 순차 취득  ·  100 scans/s 목표',19)
    c.text(32,939,'대체값은 통신 오류 의심 → 분석 빈 구간  ·  미끄러짐·그리퍼 제어·ACK 미연동',19)
    c.text(32,982,'수집 종료 / 표시 일시정지 / 기록 종료 / 장치 정지 구분  ·  기록 재생에서 명령 차단',19)
    c.text(32,1064,'디자인 검토 자료 · 실험·앱 실행·접근성·성능·하드웨어 검증 결과가 아님',15,'muted')
    return c

def main():
    canvases=[a_observe(),b_compare(),c_present()]
    names=['A-observation.png','B-experiment-comparison.png','C-presentation.png']
    imgs=[c.save(n) for c,n in zip(canvases,names)]
    other=[(overview(imgs),'comparison.png'),(states(),'states.png'),(compact(),'compact-1024.png')]
    saved=[c.save(n) for c,n in other]
    pages=[saved[0],*imgs,saved[1],saved[2]]
    # PDF is a raster review packet; UTF-8 Markdown carries searchable Korean text.
    pages[0].save(ROOT/'design-review.pdf','PDF',save_all=True,append_images=pages[1:],resolution=140.0,title='Tactile PC app synthetic design review')
    issues=[]
    for c in canvases+[o[0] for o in other]:
        for t in c.bounds:
            if (t['maxw'] and t['width']>t['maxw']) or t['x']+t['width']>c.w-5 or t['y']+t['height']>c.h-5:
                issues.append(t)
    print(json.dumps({'png_count':6,'pdf_pages':len(pages),'text_bounds_violations':len(issues)}))

if __name__=='__main__': main()
