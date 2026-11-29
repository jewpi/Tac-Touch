"""Static desktop review boards. Synthetic values; no device or app implementation."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import math

ROOT = Path(__file__).resolve().parent
W, H, S = 1600, 1000, 2
FONT = Path('C:/Windows/Fonts/malgun.ttf')
BOLD = Path('C:/Windows/Fonts/malgunbd.ttf')
P = dict(bg='#F1F3F5', panel='#FFFFFF', ink='#182735', sub='#526373', line='#D6DDE3', accent='#176B78', blue='#2167BC', orange='#A65112', soft='#E7F1F2', warning='#FFF2DF', warnink='#88500C', muted='#EEF0F2', disabled='#6B747D', grid='#E5EBEF')
DARK = dict(bg='#101A22', panel='#172630', ink='#EAF0F3', sub='#AEC0CC', line='#354853', accent='#69CAD0', blue='#77B8F3', orange='#F7BA7B', soft='#203B43', warning='#413425', warnink='#F6CE9B', muted='#25323B', disabled='#A5B1BB', grid='#30424C')
TEXT_BOXES = []

class Board:
    def __init__(self, title, dark=False):
        self.p = DARK if dark else P
        self.im = Image.new('RGB', (W*S,H*S), self.p['bg'])
        self.d = ImageDraw.Draw(self.im)
        self.title = title
        self.boxes = []
    def rect(self, box, fill, outline=None, radius=0, width=1):
        box = tuple(round(v*S) for v in box)
        if radius: self.d.rounded_rectangle(box, radius*S, fill=fill, outline=outline, width=width*S)
        else: self.d.rectangle(box, fill=fill, outline=outline, width=width*S)
    def line(self, points, color=None, width=1):
        self.d.line([(round(x*S),round(y*S)) for x,y in points], fill=color or self.p['line'], width=width*S)
    def t(self, x,y,s,size=18,color=None,bold=False):
        f=ImageFont.truetype(str(BOLD if bold else FONT),size*S)
        self.d.text((round(x*S),round(y*S)),s,font=f,fill=color or self.p['ink'],anchor='lt')
        bb=self.d.textbbox((round(x*S),round(y*S)),s,font=f,anchor='lt')
        assert bb[0]>=0 and bb[1]>=0 and bb[2]<=W*S and bb[3]<=H*S, (self.title,s,bb)
        self.boxes.append(dict(text=s,box=[round(v/S,2) for v in bb]))
    def pill(self,x,y,s,tone='soft',size=16):
        f=ImageFont.truetype(str(FONT),size*S)
        w=self.d.textlength(s,font=f)/S+24
        self.rect((x,y,x+w,y+30),self.p[tone],radius=5)
        self.t(x+12,y+6,s,size,self.p['warnink'] if tone=='warning' else self.p['accent'])
        return w
    def button(self,x,y,w,s,primary=False,disabled=False,h=36):
        fill=self.p['muted'] if disabled else self.p['accent'] if primary else self.p['panel']
        self.rect((x,y,x+w,y+h),fill,outline=None if primary else self.p['line'],radius=4)
        self.t(x+12,y+9,s,16,self.p['disabled'] if disabled else self.p['bg'] if primary else self.p['ink'])
    def panel(self,x,y,w,h,title=None):
        self.rect((x,y,x+w,y+h),self.p['panel'],outline=self.p['line'])
        if title:
            self.t(x+18,y+17,title,19,bold=True)
            self.line([(x,y+52),(x+w,y+52)])
            self.line([(x+w-34,y+21),(x+w-22,y+21)])
    def dot(self,x,y,c): self.d.ellipse((int((x-4)*S),int((y-4)*S),int((x+4)*S),int((y+4)*S)),fill=c)
    def arrow(self,cx,cy,dx,dy,color=None,width=3):
        color=color or self.p['accent']
        ex,ey=cx+dx,cy-dy
        self.line([(cx,cy),(ex,ey)],color,width)
        a=math.atan2(ey-cy,ex-cx)
        l=13
        self.line([(ex-l*math.cos(a-0.48),ey-l*math.sin(a-0.48)),(ex,ey),(ex-l*math.cos(a+0.48),ey-l*math.sin(a+0.48))],color,width)
    def gridvector(self,x,y,w,h,dx,dy,bad=False):
        cx,cy=x+w/2,y+h/2
        self.line([(x+12,cy),(x+w-12,cy)],self.p['line'])
        self.line([(cx,y+12),(cx,y+h-12)],self.p['line'])
        self.t(x+w-19,cy+5,'x',13,self.p['sub'])
        self.t(cx+6,y+8,'y',13,self.p['sub'])
        if bad:
            self.line([(cx-15,cy-15),(cx+15,cy+15)],self.p['warnink'],2)
            self.line([(cx+15,cy-15),(cx-15,cy+15)],self.p['warnink'],2)
        else:
            self.dot(cx,cy,self.p['accent'])
            self.arrow(cx,cy,dx,dy)
    def chrome(self,subtitle,replay=False):
        p=self.p
        self.rect((0,0,W,34),p['panel'])
        self.rect((12,10,26,24),p['accent'],radius=2)
        self.t(38,9,'TacRobot Studio  ·  '+subtitle,16,bold=True)
        self.line([(1461,19),(1473,19)],p['sub'])
        self.rect((1510,12,1521,23),None,p['sub'])
        self.line([(1554,12),(1566,24)],p['sub'])
        self.line([(1566,12),(1554,24)],p['sub'])
        self.rect((0,34,W,68),p['panel'])
        self.t(24,44,'파일    장치    보기    실험    도움말',16,p['sub'])
        self.t(1350,44,'검토용 PC 앱 시안',16,p['sub'])
        self.rect((0,68,W,134),p['panel'])
        self.line([(0,68),(W,68)])
        self.t(24,90,'COM 포트',16,p['sub'])
        self.button(116,81,116,'COM7' if not replay else '미연결')
        self.button(244,81,145,'921600 baud',disabled=replay)
        self.button(401,81,169,'4채널 · 21열',disabled=replay)
        self.button(582,81,122,'연결 해제' if not replay else '연결',disabled=replay)
        self.line([(724,81),(724,118)])
        self.button(744,81,150,'화면 일시정지' if not replay else '재생 일시정지')
        self.button(906,81,115,'기록 종료' if not replay else '파일 열기',primary=True)
        self.t(1040,88,'로컬 기록 중' if not replay else '파일 재생 · 제어 불가',17,p['accent'],bold=True)
        self.t(1040,110,'화면을 멈춰도 수집·기록 계속' if not replay else '장치 명령은 전송하지 않음',13,p['sub'])
        self.pill(1330,85,'합성 예시 · 실측 아님','warning',16)
        self.rect((0,134,W,164),p['soft'])
        self.t(24,142,'전체 파형·수치·수신률·이벤트는 합성 시안입니다. 장치 연결과 앱 동작을 검증한 화면이 아닙니다.',14,p['accent'])
        self.line([(0,968),(W,968)])
        self.t(24,980,'정적 디자인 · 앱 미구현   |   4채널 순차 취득 · 동시 샘플 아님',14,p['sub'])
        self.t(1000,980,'100 scans/s는 코드 목표 · 실제 성능은 별도 측정',14,p['sub'])
    def chart(self,x,y,w,h,title,raw=False,gap=None,compare=False,cursor=False,relative=False):
        p=self.p
        self.t(x,y,title,17,bold=True)
        px,py,pw,ph=x+48,y+36,w-62,h-78
        self.rect((px,py,px+pw,py+ph),p['panel'])
        for i in range(5):
            yy=py+ph*i/4
            self.line([(px,yy),(px+pw,yy)],p['grid'])
            label=str(255-round(255*i/4)) if raw else str(40-round(80*i/4))
            self.t(x,yy-7,label,12,p['sub'])
        for i in range(6):
            xx=px+pw*i/5
            self.line([(xx,py),(xx,py+ph)],p['grid'])
            self.t(xx-9,py+ph+9,f'{i*2-5.7:.1f}' if relative else str(i*2),12,p['sub'])
        self.t(px+pw-175,py+ph+28,'기준점 상대 시간 (s)' if relative else '보드 스캔 시작 (s)',12,p['sub'])
        if gap:
            ga,gb=gap
            self.rect((px+pw*ga,py,px+pw*gb,py+ph),p['warning'])
            self.t(px+pw*ga+5,py+8,'오류 의심',12,p['warnink'])
        for n,col in enumerate([p['blue'],p['orange']] if not raw else [p['accent']]):
            segments=[]; seg=[]
            for i in range(321):
                q=i/320
                if gap and gap[0]<=q<=gap[1]:
                    if seg:segments.append(seg);seg=[]
                    continue
                if raw: val=.47+.10*math.sin(q*16)+.03*math.sin(q*61)
                else:
                    pulse=math.exp(-((q-.57-n*.012)/.037)**2)
                    val=.51-.30*pulse*(1 if n==0 else -.72)+.025*math.sin(q*72+n*2)+.018*math.cos(q*161+n)
                    if compare: val+=.06*math.exp(-((q-.61)/.05)**2)
                seg.append((px+pw*q,py+ph*val))
            if seg:segments.append(seg)
            for seg in segments:
                if n==1:
                    for j in range(0,len(seg)-1,6):self.line(seg[j:j+4],col,2)
                else:self.line(seg,col,2)
        if cursor:
            self.line([(px+pw*.57,py),(px+pw*.57,py+ph)],p['accent'],1)
            self.pill(px+pw*.57+8,py+ph-32,'기준점 A',size=12)
    def save(self,name):
        out=self.im.resize((W,H),Image.Resampling.LANCZOS)
        out.save(ROOT/name)
        TEXT_BOXES.append(dict(screen=name,text_boxes=self.boxes))
        return out

def console():
    b=Board('A 연구용 관측 콘솔');p=b.p;b.chrome('관측 콘솔')
    b.t(24,180,'연구용 관측 콘솔',28,bold=True)
    b.t(1092,187,'보드 93.6 scans/s   ·   PC 94.0 rows/s',17,p['sub'])
    b.panel(24,228,300,602,'채널 움직임')
    b.t(42,294,'센서 좌표 · 실물 위치 미확정',15,p['sub'])
    for n,(dx,dy) in enumerate([(34,22),(-22,15),(0,0),(19,-27)]):
        x=40+(n%2)*140;y=329+(n//2)*204
        b.rect((x,y,x+126,y+191),p['soft'] if n==2 else p['panel'],p['accent'] if n==2 else p['line'])
        b.t(x+10,y+12,'CH'+str(n),20,bold=True)
        b.t(x+10,y+40,'선택 · 오류 의심' if n==2 else '원시값 수신',12,p['warnink'] if n==2 else p['sub'])
        b.gridvector(x+5,y+59,114,73,dx,dy,n==2)
        b.t(x+10,y+144,'dx   —' if n==2 else 'dx   '+str(dx),16,p['sub'])
        b.t(x+10,y+167,'dy   —' if n==2 else 'dy   '+str(dy),16,p['sub'])
    b.t(42,752,'dx · dy : counts',16,p['sub'])
    b.button(42,785,262,'채널 배치·축 방향 설정')
    b.panel(340,228,812,602,'CH2 상세 파형')
    b.line([(824,254),(845,254)],p['blue'],2);b.t(858,245,'dx 실선',14,p['blue'])
    b.line([(960,254),(980,254)],p['orange'],2);b.t(989,245,'dy 점선',14,p['orange'])
    b.chart(362,294,768,306,'상대 이동량 (counts)',gap=(.88,1))
    b.t(362,609,'원시 품질값 (raw, 0–255) · 유효 기준 미설정',18,bold=True)
    for i,(label,value) in enumerate([('IQA','—'),('frame_avg','—'),('shutter','—')]):
        yy=649+i*47
        b.t(362,yy,label,16,p['sub']);b.t(512,yy,value,16,bold=True)
        x0,y0=577,yy+13
        b.line([(x0,y0),(1128,y0)],p['grid'])
        for start,end in [(0,.88)]:
            pts=[(x0+550*q,y0+7*math.sin(q*26+i)) for q in [start+(end-start)*j/100 for j in range(101)]]
            b.line(pts,p['accent'],2)
        b.rect((x0+550*.88,yy,x0+550,yy+29),p['warning'])
    b.t(362,798,'대체값은 분석 제외 · 원문 보존 · 0으로 연결하지 않음',14,p['warnink'])
    b.panel(1168,228,408,602,'감지·제어 연동')
    b.t(1186,298,'미끄러짐 판정',20,bold=True);b.pill(1450,293,'미연동')
    b.t(1186,336,'이동량만으로 미끄러짐을 확정할 수 없습니다.',14,p['sub'])
    b.line([(1186,378),(1558,378)])
    b.t(1186,400,'그리퍼 제어',20,bold=True);b.pill(1450,395,'미연동')
    b.t(1186,439,'명령·ACK·장치 상태 입력이 없습니다.',15,p['sub'])
    b.button(1186,480,175,'파지 단계 증가',disabled=True)
    b.button(1373,480,185,'자동 보정 시작',disabled=True)
    b.t(1186,530,'연동 후: 요청 → ACK → 실제 상태',16,p['sub'])
    b.line([(1186,570),(1558,570)])
    b.t(1186,590,'실험 기록',20,bold=True)
    b.t(1186,630,'실험 ID    demo-observe-01',17)
    b.t(1186,665,'기록 상태   로컬 기록 중 · 합성 표시',16,p['accent'])
    b.t(1186,701,'수집 상태   화면 정지와 별도로 유지',16,p['sub'])
    b.button(1186,752,372,'저장 위치 열기')
    b.panel(24,846,1552,106,'이벤트 · 합성 예시')
    b.t(42,912,'00:08.80   CH2 통신 오류 의심   ·   (0,0,0,0,255)   ·   분석 제외 / 원문 보존',15,p['warnink'])
    b.t(1000,912,'진단 원문 보기     |     수동 메모 추가',15,p['sub'])
    return b.save('concept-a-observation.png')

def workbench():
    b=Board('B 실험 비교 워크벤치');p=b.p;b.chrome('실험 비교 워크벤치',True)
    b.t(24,180,'실험 비교 워크벤치',28,bold=True)
    b.t(1050,187,'수동 기준점 정렬 · 독립 세션 비교 · 합성 예시',17,p['sub'])
    b.panel(24,228,274,720,'기록 세션')
    b.t(42,300,'열린 파일 2개 · 합성 기록',16,p['sub'])
    for n,(title,detail) in enumerate([('실험 A · 기준','demo-a.csv'),('실험 B · 비교','demo-b.csv')]):
        yy=348+n*142
        b.rect((40,yy,282,yy+121),p['soft'] if n==0 else p['panel'],p['line'])
        b.t(54,yy+17,title,20,bold=True)
        b.t(54,yy+52,detail,16,p['sub'])
        b.t(54,yy+83,'4채널 · 21열 · counts',14,p['sub'])
    b.t(42,670,'비교 채널',18,bold=True)
    b.button(42,710,238,'CH0    CH1    CH2    CH3')
    b.t(42,771,'물체·조건·장착 방향은',16,p['sub'])
    b.t(42,799,'실험 메모로 함께 보관',16,p['sub'])
    b.button(42,864,238,'메모·설정 보기')
    b.panel(314,228,840,596,'CH0 · 세션별 상대 이동량')
    b.t(336,296,'시간은 각 세션의 수동 기준점 기준 · 장치 지연 아님',15,p['sub'])
    b.chart(338,336,787,209,'실험 A   ·   dx 실선 / dy 점선',cursor=True,relative=True)
    b.chart(338,565,787,209,'실험 B   ·   dx 실선 / dy 점선',compare=True,gap=(.73,.84),cursor=True,relative=True)
    b.panel(1170,228,406,596,'선택 구간·주석')
    b.t(1188,296,'수동 기준점 A',21,bold=True)
    b.t(1188,336,'원본 시각 A / B: 각 5.70 s',17,p['sub'])
    b.line([(1188,386),(1558,386)])
    b.t(1188,408,'관찰 메모 · 합성 예시',19,bold=True)
    b.t(1188,450,'“접촉면 이동을 관찰”',20)
    b.t(1188,488,'수동 라벨이며 감지 결과가 아닙니다.',15,p['sub'])
    b.button(1188,532,370,'주석 편집')
    b.line([(1188,590),(1558,590)])
    b.t(1188,612,'장치 제어',20,bold=True)
    b.pill(1188,652,'기록 재생 중 · 명령 전송 불가','warning')
    b.button(1188,701,370,'파지 단계 증가 · 재생 중 비활성',disabled=True)
    b.t(1188,755,'그리퍼 인터페이스도 아직 미연동',16,p['sub'])
    b.panel(314,840,1262,108,'재생 위치')
    b.button(334,902,106,'이전 구간');b.button(452,902,94,'재생',primary=True)
    b.line([(575,921),(1338,921)],p['line'],4)
    b.line([(575,921),(977,921)],p['accent'],4)
    b.dot(977,921,p['accent'])
    b.t(1370,913,'5.70 / 10.00 s',16,p['sub'])
    return b.save('concept-b-workbench.png')

def showcase():
    b=Board('C 시연 집중 뷰',True);p=b.p;b.chrome('시연 집중 뷰')
    b.t(24,180,'시연 집중 뷰',28,bold=True)
    b.t(1050,187,'방향 관찰과 상태 설명 · 발표장용 대비',17,p['sub'])
    b.panel(24,228,974,578,'채널 이동 · 센서 좌표')
    b.t(46,294,'임시 2×2 배치 · CH 번호와 실물 위치 대응 미확정',18,p['sub'])
    for n,(dx,dy) in enumerate([(34,22),(-22,15),(28,18),(19,-27)]):
        x=44+(n%2)*474;y=341+(n//2)*223
        b.line([(x,y+202),(x+442,y+202)])
        b.t(x+8,y+13,'CH'+str(n),27,bold=True)
        b.t(x+8,y+53,'상대 이동',17,p['sub'])
        b.gridvector(x+160,y+4,220,152,dx*2,dy*2)
        b.t(x+8,y+171,'dx '+str(dx)+'    dy '+str(dy)+'  counts',20,p['sub'])
    b.panel(1014,228,562,578,'연동 상태')
    b.t(1040,304,'촉각 데이터를 관찰합니다',28,bold=True)
    b.t(1040,356,'이 화면의 움직임은 합성 예시입니다.',19,p['sub'])
    b.line([(1040,411),(1550,411)])
    for i,(title,state,detail) in enumerate([
        ('미끄러짐 판정','미연동','이동량만으로 발생·전조를 확정하지 않습니다.'),
        ('그리퍼 피드백','미연동','명령·ACK·실제 장치 상태가 필요합니다.')]):
        yy=439+i*132
        b.t(1040,yy,title,23,bold=True);b.pill(1440,yy-1,state)
        b.t(1040,yy+47,detail,16,p['sub'])
    b.button(1040,736,510,'자동 보정 시작 · 인터페이스 미연동',disabled=True,h=43)
    b.panel(24,822,974,126,'CH0 움직임 요약 · 합성 예시')
    pts=[(48+925*q,916-24*math.exp(-((q-.56)/.04)**2)+5*math.sin(q*48)) for q in [i/350 for i in range(351)]]
    b.line([(48,916),(974,916)],p['grid']);b.line(pts,p['blue'],3)
    b.t(48,932,'-10 s',11,p['sub']);b.t(954,932,'0 s',11,p['sub'])
    b.t(742,852,'dx (counts) · 최근 10 s',15,p['sub'])
    b.panel(1014,822,562,126,'운영 상태 · 합성 표시')
    b.t(1040,895,'PC 94.0 rows/s   ·   로컬 기록 중',20,p['accent'])
    return b.save('concept-c-showcase.png')

def compare(images):
    b=Board('3안 비교');p=b.p
    b.t(36,32,'촉각 센서 PC 앱 · GUI 시안 비교',32,bold=True)
    b.t(36,84,'모든 화면은 정적 시안입니다. 파형·숫자·상태는 합성 예시이며, 앱과 장치를 구현·시험한 결과가 아닙니다.',17,p['sub'])
    labels=[('A · 연구용 관측 콘솔','기본 화면 추천','데이터가 들어오는지, 어느 채널이 움직이는지 확인','CH2 오류 의심 · gap · raw 상세 · 최소 기록'),('B · 실험 비교 워크벤치','기록 검토용 확장','두 실험을 같은 채널·기준점으로 비교','세션 재생 · 수동 라벨 · 비교 구간 · 제어 차단'),('C · 시연 집중 뷰','최종 시연용 확장','관객이 채널 움직임과 연동 상태를 빠르게 이해','큰 이동 벡터 · 상태 설명 · 최소 정보')]
    for i,(title,role,goal,detail) in enumerate(labels):
        x=36+i*523
        b.t(x,145,title,22,bold=True)
        b.pill(x,188,role)
        preview=images[i].resize((490,307),Image.Resampling.LANCZOS)
        b.im.paste(preview.resize((980,614),Image.Resampling.LANCZOS),(x*S,240*S))
        b.t(x,577,goal,17,bold=True)
        b.t(x,618,detail,15,p['sub'])
        b.line([(x,669),(x+490,669)])
    b.t(36,715,'추천 방향',25,bold=True)
    b.t(36,760,'A를 최초 관측 화면으로 만들고, 같은 데이터 경로에 B의 기록 검토와 C의 확대 보기를 추가합니다.',21)
    b.t(36,806,'선택은 검토 후 결정합니다. 이번 제안은 프레임워크 확정·기능 개발 착수·실제 제어 승인과 구분합니다.',18,p['sub'])
    b.rect((36,871,1564,954),p['soft'])
    b.t(56,893,'공통 기준: counts / raw 유지 · 4채널 순차 취득 · 물리 위치 미확정 · 미끄러짐 판정·그리퍼 제어 미연동',18,p['accent'],bold=True)
    b.t(56,926,'힘·압력·온도·원시 영상은 현재 입력에 없습니다. 100 scans/s는 코드 목표이며 실측 수신률은 따로 확인해야 합니다.',16,p['sub'])
    return b.save('concepts-comparison.png')

if __name__=='__main__':
    ROOT.mkdir(parents=True,exist_ok=True)
    images=[console(),workbench(),showcase()]
    compare(images)
    images[0].save(ROOT/'gui-design-concepts.pdf','PDF',resolution=144,save_all=True,append_images=images[1:])
    print('Generated 4 PNGs + 3-page PDF; all text boxes within canvas.')
