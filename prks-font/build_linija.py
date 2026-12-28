# "PRKS Linija": title font of PRKS. One line, square corners, drawn like the icons. Built from centre lines.
import math,sys
from shapely.geometry import LineString,Polygon,box,Point
from shapely.ops import unary_union
from shapely import affinity
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
CAP,XH,ASC,DSC=700,510,740,-190
def rnd(pts,closed=False,k=9):
    p=[(a if len(a)==3 else (*a,0)) for a in pts]; n=len(p); out=[]
    for i,(x,y,r) in enumerate(p):
        if r==0 or (not closed and i in(0,n-1)): out.append((x,y)); continue
        ax,ay,_=p[i-1]; bx,by,_=p[(i+1)%n]; u=((ax-x),(ay-y)); v=((bx-x),(by-y)); lu,lv=math.hypot(*u),math.hypot(*v)
        r=min(r,lu*.999 if (not closed and i==1) else lu/2+1e-6 if p[i-1][2] else lu,lv/2+1e-6 if p[(i+1)%n][2] else lv); s=(x+u[0]/lu*r,y+u[1]/lu*r); e=(x+v[0]/lv*r,y+v[1]/lv*r)
        # superellipse-like corner (cubic, stronger than a circle)
        c1=(s[0]+(x-s[0])*.6,s[1]+(y-s[1])*.6); c2=(e[0]+(x-e[0])*.6,e[1]+(y-e[1])*.6)
        for t in range(k+1):
            t/=k; m=1-t; out.append((m**3*s[0]+3*m*m*t*c1[0]+3*m*t*t*c2[0]+t**3*e[0],m**3*s[1]+3*m*m*t*c1[1]+3*m*t*t*c2[1]+t**3*e[1]))
    if closed: out.append(out[0]); out.append(out[1])
    return out
def build(w):
    h=w/2; G={}
    S=lambda pts,closed=False,ww=None:LineString(rnd(pts,closed)).buffer((ww or w)/2,cap_style='flat',join_style='mitre',mitre_limit=6)
    def dot(x,y,s=None): s=(s or w*1.12)/2; return box(x-s,y-s,x+s,y+s)
    def g(name,W,*parts,clip=None,lsb=None,rsb=None):
        u=unary_union(parts); 
        if clip: u=u.intersection(box(-900,clip[0],2900,clip[1]))
        G[name]=dict(shape=u,W=W,lsb=lsb,rsb=rsb)
    B=h
    # letters that exist in capital and small size (Latin and Cyrillic): H height, r radius, scale of width
    def both(H,f,up):
        T=H-h; M=T*.5+B*.5; r=(170 if up else 135); sc=f; out={}
        W=lambda v:v*sc
        out['O']=(W(480),[S([(0,B,r),(W(480),B,r),(W(480),T,r),(0,T,r)],True)])
        out['C']=(W(450),[S([(W(450),B+(T-B)*.27),(W(450),B,r),(0,B,r),(0,T,r),(W(450),T,r),(W(450),T-(T-B)*.27)])])
        out['T']=(W(470),[S([(-h*.0,T),(W(470),T)]),S([(W(235),0),(W(235),T)])])
        out['H']=(W(460),[S([(0,0),(0,H)]),S([(W(460),0),(W(460),H)]),S([(0,M),(W(460),M)])])
        out['P_c']=(W(460),[S([(0,0),(0,T),(W(460),T),(W(460),0)])])
        out['X']=(W(470),[S([(-20,-30),(W(470)+20,H+30)]),S([(-20,H+30),(W(470)+20,-30)])])
        out['B_v']=(W(420),[S([(0,B),(0,T),(W(385),T,r*.7),(W(385),M+10,r*.7),(0,M+10)]),S([(0,M+10),(W(420),M+10,r*.75),(W(420),B,r*.75),(0,B),(0,M+10)])])
        out['G_c']=(W(370),[S([(0,0),(0,T),(W(370),T)])])
        out['D_c']=(W(500),[S([(W(70),B),(W(110),T),(W(440),T),(W(440),B)]),S([(-W(10),-w*1.15),(-W(10),B),(W(520),B),(W(520),-w*1.15)])])
        out['Zh']=(W(660),[S([(W(330),0),(W(330),H)]),S([(0-20,H+34),(W(255),M+0),(-20,-34)]),S([(W(660)+20,H+34),(W(405),M),(W(660)+20,-34)]),S([(W(235),M),(W(425),M)])])
        out['Ze']=(W(410),[S([(0,T-(T-B)*.2),(0,T,r*.8),(W(385),T,r*.7),(W(385),M+10,r*.6),(W(130),M+10)]),S([(W(130),M+10),(W(410),M+10,r*.7),(W(410),B,r*.8),(0,B,r*.8),(0,B+(T-B)*.2)])])
        out['I_c']=(W(470),[S([(0,H),(0,0)]),S([(W(470),H),(W(470),0)]),S([(0,B+w*.62),(W(470),T-w*.62)])])
        out['K_c']=(W(420),[S([(0,0),(0,H)]),S([(0,M),(W(130),M)]),S([(W(420)+20,H+34),(W(130),M),(W(420)+20,-34)])])
        out['L_c']=(W(470),[S([(-W(30),B),(W(60),B,60),(W(100),T),(W(470),T),(W(470),0)])])
        out['M']=(W(560),[S([(0,0),(0,T),(W(280),B+(T-B)*(.25 if up else .2)),(W(560),T),(W(560),0)])])
        out['Lj']=(W(720),[S([(-W(30),B),(W(50),B,60),(W(90),T),(W(390),T),(W(390),B),(W(720),B,r*.7),(W(720),M+10,r*.7),(W(390),M+10)])])
        out['Nj']=(W(720),[S([(0,0),(0,H)]),S([(0,M+10),(W(720),M+10,r*.7),(W(720),B,r*.7),(W(390),B),(W(390),H)])])
        out['Tse']=(W(500),[S([(0,H),(0,B),(W(520),B),(W(520),-w*1.15)]),S([(W(430),B),(W(430),H)])])
        out['Che']=(W(420),[S([(0,H),(0,M-10,r*.6),(W(420),M-10)]),S([(W(420),0),(W(420),H)])])
        out['Dzh']=(W(460),[S([(0,H),(0,B),(W(460),B),(W(460),H)]),S([(W(230),B),(W(230),-w*1.3)])])
        out['Sha']=(W(620),[S([(0,H),(0,B),(W(620),B),(W(620),H)]),S([(W(310),B),(W(310),H)])])
        out['E']=(W(390),[S([(W(390),T),(0,T),(0,B),(W(390),B)]),S([(0,M),(W(350),M)])])
        return out
    U=both(CAP,1,True); L_=both(XH,.86,False)
    T=CAP-h; M=T*.5+B*.5; r=170
    def put(ch,src): g(ch,src[0],*src[1],clip=(-400,1400))
    clipc=(0,CAP)
    for ch,k in dict(O='O',C='C',T='T',H='H',X='X',B='B_v',M='M',E='E').items(): g(ch,U[k][0],*U[k][1],clip=clipc)
    g('A',520,S([(-22,-60),(260,T+0),(542,-60)]),S([(95,200),(425,200)]),clip=clipc)
    g('D',460,S([(0,B),(0,T),(460,T,r*1.1),(460,B,r*1.1),(0,B),(0,B+10)]),clip=clipc)
    g('F',370,S([(370,T),(0,T),(0,0)]),S([(0,M),(330,M)]),clip=clipc)
    g('G',470,S([(470,T-150),(470,T,r),(0,T,r),(0,B,r),(470,B,r),(470,M-5),(260,M-5)]),clip=clipc)
    g('I',0,S([(0,0),(0,CAP)]))
    g('J',330,S([(0,B+150),(0,B,r*.85),(330,B,r*.85),(330,CAP)]))
    g('K',430,S([(0,0),(0,CAP)]),S([(0,M),(120,M)]),S([(455,CAP+40),(120,M),(455,-40)]),clip=clipc)
    g('L',360,S([(0,CAP),(0,B),(360,B)]))
    g('N',480,S([(0,0),(0,T)]),S([(480,B),(480,CAP)]),S([(0,CAP-h*.6),(480,h*.6)]),S([(0,0),(0,CAP)]),S([(480,0),(480,CAP)]),clip=clipc)
    g('P',420,S([(0,0),(0,T),(420,T,r*.85),(420,M-35,r*.85),(0,M-35)]),clip=clipc)
    g('Q',480,U['O'][1][0],S([(300,170),(520,-70)]),clip=(-60,CAP))
    g('R',430,S([(0,0),(0,T),(420,T,r*.85),(420,M-20,r*.85),(0,M-20)]),S([(215,M-20),(452,-40)]),clip=clipc)
    g('S',420,S([(420,T-135),(420,T,r*.85),(0,T,r*.85),(0,M+5,r*.7),(420,M+5,r*.7),(420,B,r*.85),(0,B,r*.85),(0,B+135)]),clip=clipc)
    g('U',460,S([(0,CAP),(0,B,r),(460,B,r),(460,CAP)]))
    g('V',500,S([(-20,CAP+50),(250,B-0),(520,CAP+50)]),clip=clipc)
    g('W',740,S([(-16,CAP+60),(185,B),(370,T),(555,B),(756,CAP+60)]),clip=clipc)
    g('Y',480,S([(-22,CAP+44),(240,M-30),(502,CAP+44)]),S([(240,0),(240,M+20)]),clip=clipc)
    g('Z',420,S([(0,T),(420,T),(0,B),(420,B)]),clip=clipc)
    # small
    X=XH-h; m=X*.5+B*.5; q=135; A_=ASC
    cl=(0,XH)
    g('a',370,S([(25,X),(370,X,q),(370,0)]),S([(370,m+15),(0,m+15,q*.75),(0,B,q*.75),(370,B)]),clip=cl)
    g('b',390,S([(0,A_),(0,B),(390,B,q),(390,X,q),(0,X)]))
    g('c',360,S([(360,B+100),(360,B,q),(0,B,q),(0,X,q),(360,X,q),(360,X-100)]))
    g('d',390,S([(390,A_),(390,B),(0,B,q),(0,X,q),(390,X)]))
    g('e',390,S([(375,B),(0,B,q),(0,X,q),(390,X,q),(390,m),(0,m)]))
    g('f',250,S([(75,0),(75,A_-h,q*.8),(250,A_-h)]),S([(-20,X),(235,X)]))
    g('g',390,S([(390,X),(0,X,q),(0,B,q),(390,B)]),S([(390,XH),(390,DSC+h,q),(25,DSC+h)]))
    g('h',380,S([(0,0),(0,A_)]),S([(0,X),(380,X,q),(380,0)]))
    g('dotlessi',0,S([(0,0),(0,XH)])); g('i',0,S([(0,0),(0,XH)]),dot(0,XH+125))
    g('dotlessj',60,S([(90,XH),(90,DSC+h,q*.75),(-40,DSC+h)]),lsb=-40); g('j',60,S([(90,XH),(90,DSC+h,q*.75),(-40,DSC+h)]),dot(90,XH+125),lsb=-40)
    g('k',360,S([(0,0),(0,A_)]),S([(0,m),(105,m)]),S([(388,XH+40),(105,m),(388,-40)]),clip=(0,A_))
    G['k']['shape']=unary_union([S([(0,0),(0,A_)]),unary_union([S([(0,m),(105,m)]),S([(388,XH+40),(105,m),(388,-40)])]).intersection(box(-99,0,999,XH))])
    g('l',110,S([(0,A_),(0,B,q*.75),(110,B)]))
    g('m',620,S([(0,0),(0,XH)]),S([(0,X),(310,X,q*.9),(310,0)]),S([(300,X),(620,X,q*.9),(620,0)]))
    g('n',380,S([(0,0),(0,XH)]),S([(0,X),(380,X,q),(380,0)]))
    g('o',400,S([(0,B,q),(400,B,q),(400,X,q),(0,X,q)],True))
    g('p',390,S([(0,DSC),(0,X),(390,X,q),(390,B,q),(0,B)])); g('q',390,S([(390,DSC),(390,X),(0,X,q),(0,B,q),(390,B)]))
    g('r',230,S([(0,0),(0,XH)]),S([(0,X),(230,X)]))
    g('s',340,S([(325,X),(0,X,q*.75),(0,m+4,q*.6),(340,m+4,q*.6),(340,B,q*.75),(10,B)]))
    g('t',240,S([(75,A_-90),(75,B,q*.8),(240,B)]),S([(-20,X),(230,X)]))
    g('u',380,S([(0,XH),(0,B,q),(380,B)]),S([(380,0),(380,XH)]))
    g('v',400,S([(-18,XH+44),(200,B),(418,XH+44)]),clip=cl); g('w',600,S([(-14,XH+50),(150,B),(300,X),(450,B),(614,XH+50)]),clip=cl)
    g('x',380,S([(-20,-30),(400,XH+30)]),S([(-20,XH+30),(400,-30)]),clip=cl)
    g('y',390,S([(0,XH),(0,B,q),(390,B)]),S([(390,XH),(390,DSC+h,q),(25,DSC+h)]))
    g('z',350,S([(0,X),(350,X),(0,B),(350,B)]),clip=cl)
    # figures (all the same width)
    F=400
    g('zero',F,S([(0,B,q),(F,B,q),(F,T,q),(0,T,q)],True),S([(F*.5,M-70),(F*.5,M+70)]))
    g('one',F,S([(40,T-90),(215,T),(215,0)]),S([(45,B),(F-15,B)]),clip=clipc)
    g('two',F,S([(0,T-120),(0,T,q),(F,T,q),(F,M+60,60),(0,B),(F,B)]),clip=clipc)
    g('three',F,S([(0,T),(F,T,q),(F,M+12,q*.7),(130,M+12)]),S([(130,M+12),(F,M+12,q*.7),(F,B,q),(0,B)]))
    g('four',F,S([(230,CAP+10),(-5,205),(F+45,205)]),S([(290,0),(290,430)]),clip=clipc)
    g('five',F,S([(F-15,T),(15,T),(15,M+45),(F,M+45,q),(F,B,q),(0,B)]))
    g('six',F,S([(F-30,T),(0,T,q),(0,B,q),(F,B,q),(F,M+45,q),(0,M+45)]))
    g('seven',F,S([(0,T),(F,T),(120,-20)]),clip=clipc)
    g('eight',F,S([(20,M+12,q*.8),(F-20,M+12,q*.8),(F-20,T,q*.8),(20,T,q*.8)],True),S([(0,B,q*.8),(F,B,q*.8),(F,M+12,q*.8),(0,M+12,q*.8)],True))
    g('nine',F,S([(30,B),(F,B,q),(F,T,q),(0,T,q),(0,M-45,q),(F,M-45)]))
    d=w*1.12
    g('period',0,dot(0,d/2)); g('comma',0,dot(0,d/2),S([(d*.12,20),(-d*.25,-110)],ww=w*.8)); g('colon',0,dot(0,d/2),dot(0,XH-d/2)); g('semicolon',0,dot(0,XH-d/2),dot(0,d/2),S([(d*.12,20),(-d*.25,-110)],ww=w*.8))
    g('exclam',0,dot(0,d/2),S([(0,190),(0,CAP)])); g('question',340,S([(0,T-120),(0,T,q),(340,T,q),(340,M+20,q*.8),(165,M+20,60),(165,190)]),dot(165,d/2))
    g('hyphen',230,S([(0,m+20),(230,m+20)])); g('endash',420,S([(0,m+20),(420,m+20)])); g('emdash',760,S([(0,m+20),(760,m+20)])); g('periodcentered',0,dot(0,m+20)); g('ellipsis',420,dot(0,d/2),dot(210,d/2),dot(420,d/2))
    qs=lambda x:S([(x+30,CAP+20),(x-15,CAP-170)]); qo=lambda x:S([(x-15,CAP+20),(x+30,CAP-170)]); qb=lambda x:S([(x+30,90),(x-15,-100)])
    g('quoteright',30,qs(0)); g('quoteleft',30,qo(0)); g('quotedblright',190,qs(0),qs(160)); g('quotedblleft',190,qo(0),qo(160)); g('quotedblbase',190,qb(0),qb(160)); g('quotesingle',0,S([(0,CAP),(0,CAP-190)])); g('quotedbl',160,S([(0,CAP),(0,CAP-190)]),S([(160,CAP),(160,CAP-190)]))
    g('parenleft',150,S([(150,CAP+40),(0,CAP-110,90),(0,10,90),(150,-140)])); g('parenright',150,S([(0,CAP+40),(150,CAP-110,90),(150,10,90),(0,-140)]))
    g('bracketleft',150,S([(150,CAP+20),(0,CAP+20),(0,-120),(150,-120)])); g('bracketright',150,S([(0,CAP+20),(150,CAP+20),(150,-120),(0,-120)]))
    g('slash',300,S([(0,-80),(300,CAP+40)])); g('plus',380,S([(0,M),(380,M)]),S([(190,M-190),(190,M+190)])); g('equal',380,S([(0,M-85),(380,M-85)]),S([(0,M+85),(380,M+85)]))
    g('ampersand',500,S([(400,T),(70,T,r*.6),(70,M+15,r*.5),(270,M+15)]),S([(270,M+15),(0,M+15,r*.75),(0,B,r*.85),(400,B,r*.85),(400,M+140)]),S([(250,M+15),(510,M+15)]),clip=clipc); g('percent',560,S([(90,-20),(470,CAP+20)]),S([(0,T-190,70),(170,T-190,70),(170,T,70),(0,T,70)],True,w*.8),S([(390,B,70),(560,B,70),(560,B+190,70),(390,B+190,70)],True,w*.8))
    g('numbersign',440,S([(110,0),(170,CAP)]),S([(290,0),(350,CAP)]),S([(0,220),(420,220)]),S([(30,480),(450,480)])); g('asterisk',260,*[S([(130+165*math.cos(t),540+165*math.sin(t)),(130-165*math.cos(t),540-165*math.sin(t))],ww=w*.75) for t in (math.pi/2,math.pi/6,-math.pi/6)])
    for n,x,R in (('z',-h*.7,350+h*.7),('Z',-h*.7,420+h*.7),('two',-h*.7,999),('seven',-999,F+h)): G[n]['shape']=G[n]['shape'].intersection(box(x,-300,R,900))
    # accents over small and capital letters
    def acc(base,name,kind,up):
        s=G[base]; y=(CAP if up else XH)+70; cx=s['W']/2 if base not in('dotlessi',) else 0; b=lambda pts:affinity.translate(S(pts,ww=w*.82),cx,y)
        p={'caron':b([(-105,115),(0,20),(105,115)]),'acute':b([(-40,0),(55,130)]),'grave':b([(40,0),(-55,130)]),'dieresis':unary_union([affinity.translate(dot(-85,60,w*.95),cx,y),affinity.translate(dot(85,60,w*.95),cx,y)]),'macron':b([(-130,60),(130,60)]),'circumflex':b([(-105,20),(0,115),(105,20)])}[kind]
        G[name]=dict(shape=unary_union([s['shape'],p]),W=s['W'],lsb=None,rsb=None,like=base)
    AC=[('c','č','caron',0),('c','ć','acute',0),('s','š','caron',0),('z','ž','caron',0),('C','Č','caron',1),('C','Ć','acute',1),('S','Š','caron',1),('Z','Ž','caron',1),('e','é','acute',0),('e','è','grave',0),('e','ê','circumflex',0),('a','à','grave',0),('a','á','acute',0),('a','ä','dieresis',0),('o','ö','dieresis',0),('u','ü','dieresis',0),('o','ó','acute',0),('n','ń','acute',0),('a','ā','macron',0),('i_','í','acute',0),('r','ř','caron',0),('e','ě','caron',0),('E','É','acute',1),('O','Ö','dieresis',1),('U','Ü','dieresis',1),('A','Ä','dieresis',1)]
    for b_,n,k,u in AC: acc('dotlessi' if b_=='i_' else b_,n,k,u)
    g('đ',390,S([(390,A_),(390,B),(0,B,q),(0,X,q),(390,X)]),S([(230,A_-115),(505,A_-115)],ww=w*.85)); g('Đ',460,G['D']['shape'],S([(-90,M),(210,M)]))
    # Cyrillic
    same=dict(zip('АВЕЈЅКМНОРСТХаеорсухјѕ',['A','B','E','J','S','K','M','H','O','P','C','T','X','a','e','o','p','c','y','x','j','s']))
    for cy,la in same.items(): G[cy]=dict(G[la],like=la)
    cyU=dict(Г='G_c',Д='D_c',Ж='Zh',З='Ze',И='I_c',Л='L_c',Љ='Lj',Њ='Nj',П='P_c',Ц='Tse',Ч='Che',Џ='Dzh',Ш='Sha'); cyL=dict(г='G_c',д='D_c',ж='Zh',з='Ze',и='I_c',к='K_c',л='L_c',љ='Lj',м='M',н='H',њ='Nj',п='P_c',т='T',в='B_v',ц='Tse',ч='Che',џ='Dzh',ш='Sha')
    low=('D_c','Tse','Dzh')
    for ch,k in cyU.items(): g(ch,U[k][0],*U[k][1],clip=(-300 if k in low else 0,CAP))
    for ch,k in cyL.items(): g(ch,L_[k][0],*L_[k][1],clip=(-300 if k in low else 0,XH))
    g('Б',420,S([(385,T),(0,T),(0,B),(420,B,r*.8),(420,M+20,r*.8),(0,M+20)])); g('У',470,S([(-10,CAP+30),(245,220)]),S([(495,CAP+40),(255,130,120),(150,B,60),(60,B)]),clip=clipc)
    g('Ф',560,S([(280,-40),(280,CAP+40)]),S([(0,150,r*.8),(560,150,r*.8),(560,CAP-110,r*.8),(0,CAP-110,r*.8)],True))
    g('Ђ',560,S([(-60,T),(420,T)]),S([(150,0),(150,T)]),S([(150,M+40),(560,M+40,r*.8),(560,DSC*.0+B,r*.8),(420,B)]),clip=(-200,CAP)); g('Ћ',560,S([(-60,T),(420,T)]),S([(150,0),(150,T)]),S([(150,M+40),(560,M+40,r*.8),(560,0)]),clip=clipc)
    g('б',400,S([(370,ASC-h),(120,ASC-h,q),(0,X-20,q),(0,B,q),(400,B,q),(400,X,q),(0,X)])); g('ф',560,S([(280,DSC),(280,A_)]),S([(0,B,q),(560,B,q),(560,X,q),(0,X,q)],True))
    g('ђ',380,S([(0,0),(0,A_)]),S([(0,X),(380,X,q),(380,DSC+h,q*.8),(250,DSC+h)]),S([(-95,A_-115),(190,A_-115)],ww=w*.85)); g('ћ',380,S([(0,0),(0,A_)]),S([(0,X),(380,X,q),(380,0)]),S([(-95,A_-115),(190,A_-115)],ww=w*.85))
    return G
NAMES=dict(zip('0123456789',['zero','one','two','three','four','five','six','seven','eight','nine']))|{'.':'period',',':'comma',':':'colon',';':'semicolon','!':'exclam','?':'question','-':'hyphen','–':'endash','—':'emdash','·':'periodcentered','…':'ellipsis','’':'quoteright','‘':'quoteleft','”':'quotedblright','“':'quotedblleft','„':'quotedblbase',"'":'quotesingle','"':'quotedbl','(':'parenleft',')':'parenright','[':'bracketleft',']':'bracketright','/':'slash','+':'plus','=':'equal','&':'ampersand','%':'percent','#':'numbersign','*':'asterisk','ı':'dotlessi','ȷ':'dotlessj'}
def prof(sh,side,ys):
    o=[]
    for y in ys:
        b=sh.intersection(LineString([(-999,y),(2999,y)])); o.append(None if b.is_empty else (b.bounds[0] if side=='l' else b.bounds[2]))
    return o
def make(w,wt,path):
    G=build(w); ys=list(range(15,XH,30)); yc=list(range(15,CAP,35)); base={'.notdef':None}; cmap={}; gl={}; hm={}; P={}
    target=62-(w-86)*.18
    order=['.notdef','space']; pen=TTGlyphPen(None); gl['.notdef']=pen.glyph(); hm['.notdef']=(500,0); gl['space']=TTGlyphPen(None).glyph(); hm['space']=(235,0); cmap[32]='space'; cmap[160]='space'
    inv={v:k for k,v in NAMES.items()}
    for name,d in G.items():
        ch=inv.get(name,name if len(name)==1 else None); gn=name if len(name)>1 else 'u%04X'%ord(name); sh=d['shape']
        ref=G[d['like']]['shape'] if d.get('like') else sh; zone=yc if ref.bounds[3]>XH+60 and ref.bounds[1]>-60 else ys
        x0,_,x1,_=ref.bounds; pl=[min(v-x0,130) if v is not None else 130 for v in prof(ref,'l',zone)]; pr=[min(x1-v,130) if v is not None else 130 for v in prof(ref,'r',zone)]
        fig=name in NAMES.values() and inv.get(name,'').isdigit()
        l=max(22,target-.62*sum(pl)/len(pl)+(22 if min(pl)==0 and sum(p<3 for p in pl)>len(pl)*.6 else 0)); rr=max(22,target-.62*sum(pr)/len(pr)+(22 if sum(p<3 for p in pr)>len(pr)*.6 else 0))
        if name in('period','comma','colon','semicolon','exclam'): l=rr=62
        if fig: tot=400+w+84; l=(tot-(x1-x0))/2; rr=l
        if d.get('lsb') is not None: l=d['lsb']
        adv=round(x1-x0+l+rr); s=affinity.translate(sh,l-x0,0); pen=TTGlyphPen(None)
        for pg in (s.geoms if hasattr(s,'geoms') else [s]):
            if pg.area<30: continue
            for i,ring in enumerate([pg.exterior,*pg.interiors]):
                c=list(ring.simplify(.7).coords)[:-1]; ccw=Polygon(c).exterior.is_ccw
                if (i==0 and ccw) or (i>0 and not ccw): c=c[::-1]
                pen.moveTo((round(c[0][0]),round(c[0][1]))); [pen.lineTo((round(a),round(b))) for a,b in c[1:]]; pen.closePath()
        gl[gn]=pen.glyph(); hm[gn]=(adv,round(s.bounds[0])); order.append(gn); P[gn]=(s,adv,ref)
        if ch: cmap[ord(ch)]=gn
    fb=FontBuilder(1000,isTTF=True); fb.setupGlyphOrder(order); fb.setupCharacterMap(cmap); fb.setupGlyf(gl); fb.setupHorizontalMetrics(hm); fb.setupHorizontalHeader(ascent=968,descent=-242)
    fb.setupNameTable(dict(familyName='PRKS Linija',styleName={500:'Medium',700:'Bold'}.get(wt,'Regular'))); fb.setupOS2(sTypoAscender=968,sTypoDescender=-242,usWinAscent=968,usWinDescent=260,usWeightClass=wt,sxHeight=XH,sCapHeight=CAP); fb.setupPost()
    # kerning from the space between the shapes
    K=[]; zone=list(range(20,CAP,40)); let=[g for g in order[2:] if any(ord(c)==k for k,v in cmap.items() if v==g for c in [chr(k)] if c.isalpha() or c in '.,-')]
    R={g:[(P[g][1]-v) if v is not None else 260 for v in prof(P[g][0],'r',zone)] for g in let}; Lf={g:[v if v is not None else 260 for v in prof(P[g][0],'l',zone)] for g in let}
    rev={v:k for k,v in cmap.items()}
    for x in let:
        for y in let:
            if (rev[x]>0x3ff)!=(rev[y]>0x3ff) and rev[x]>64 and rev[y]>64: continue
            gap=[min(a,170)+min(b,170) for a,b in zip(R[x],Lf[y])]; mn=min(gap); av=sum(gap)/len(gap); ex=av-168
            if ex>28 and mn>70: k=-round(min(ex*.75,mn-62,95)); 
            else: k=0
            if k<-12: K.append(f'pos {x} {y} {k};')
    addOpenTypeFeaturesFromString(fb.font,'languagesystem DFLT dflt;languagesystem latn dflt;languagesystem cyrl dflt;\nfeature kern {\n'+'\n'.join(K)+'\n} kern;')
    fb.font.flavor='woff2'; fb.save(path); return len(order),len(K)
if __name__=='__main__':
    # python3 build_linija.py  (needs fonttools, brotli, shapely)
    import os
    here=os.path.dirname(os.path.abspath(__file__))
    for w,wt,n in ((118,700,'Bold'),): print(n,make(w,wt,os.path.join(here,f'PRKSLinija-{n}.woff2')))
