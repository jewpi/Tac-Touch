#!/usr/bin/env python3
"""AG95 모델 기준 개구폭 계산(S15P31C105-234 재현용).

GUI 기구 보기(robotModel.ts)와 같은 방법: 원시 위치 raw를 rad = (1000 - raw) / 1000 * 0.637로 바꾸고,
DH AG95 URDF의 두 그리퍼 팁 메시를 두 팁 원점을 잇는 축에 투영해 마주 보는 면 사이 거리를 잰다.
실행: python3 tools/ag95_model_gap.py (numpy 필요). 표시용 모델값이며 실측이 아니다.
"""
import xml.etree.ElementTree as ET, numpy as np, struct, os
D=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dashboard", "legacy2", "Tactile-Touch-GUI", "src", "assets", "ag95")
root=ET.parse(f"{D}/dh_robotics_ag95.urdf").getroot()
def rpy(r,p,y):
    cr,sr,cp,sp,cy,sy=np.cos(r),np.sin(r),np.cos(p),np.sin(p),np.cos(y),np.sin(y)
    return np.array([[cy*cp,cy*sp*sr-sy*cr,cy*sp*cr+sy*sr],[sy*cp,sy*sp*sr+cy*cr,sy*sp*cr-cy*sr],[-sp,cp*sr,cp*cr]])
def T(xyz,R): M=np.eye(4); M[:3,:3]=R; M[:3,3]=xyz; return M
def axrot(ax,a):
    ax=np.array(ax)/np.linalg.norm(ax); K=np.array([[0,-ax[2],ax[1]],[ax[2],0,-ax[0]],[-ax[1],ax[0],0]])
    return np.eye(3)+np.sin(a)*K+(1-np.cos(a))*K@K
joints={}
for j in root.findall("joint"):
    o=j.find("origin"); xyz=[float(v) for v in (o.get("xyz","0 0 0").split())] if o is not None else [0,0,0]
    r=[float(v) for v in (o.get("rpy","0 0 0").split())] if o is not None else [0,0,0]
    a=j.find("axis"); m=j.find("mimic")
    joints[j.get("name")]=dict(parent=j.find("parent").get("link"),child=j.find("child").get("link"),type=j.get("type"),
      O=T(xyz,rpy(*r)),axis=[float(v) for v in a.get("xyz").split()] if a is not None else [1,0,0],
      mimic=(m.get("joint"),float(m.get("multiplier","1")),float(m.get("offset","0"))) if m is not None else None)
child2j={v["child"]:k for k,v in joints.items()}
def world(link,q):
    M=np.eye(4)
    while link in child2j:
        j=joints[child2j[link]]; val=0.0
        if j["type"] in("revolute","continuous"):
            val=q if j["mimic"] is None else q*j["mimic"][1]+j["mimic"][2]
            if j["mimic"] is None and child2j[link]!="gripper_finger1_joint": val=0.0
        M=j["O"]@T([0,0,0],axrot(j["axis"],val))@M; link=j["parent"]
    return M
def stl(path):
    b=open(path,"rb").read(); n=struct.unpack("<I",b[80:84])[0]; v=[]
    for i in range(n):
        o=84+i*50; v+=list(struct.unpack("<9f",b[o+12:o+48]))
    return np.array(v).reshape(-1,3)*0.001
links={l.get("name"):l for l in root.findall("link")}
def verts(link):
    vs=[]
    for vis in links[link].findall("visual"):
        mesh=vis.find("geometry/mesh"); o=vis.find("origin")
        xyz=[float(v) for v in o.get("xyz","0 0 0").split()] if o is not None else [0,0,0]; r=[float(v) for v in o.get("rpy","0 0 0").split()] if o is not None else [0,0,0]
        P=stl(f"{D}/meshes/visual/"+os.path.basename(mesh.get("filename"))); P=(T(xyz,rpy(*r))@np.c_[P,np.ones(len(P))].T).T[:,:3]; vs.append(P)
    return np.vstack(vs)
A,B="gripper_finger1_finger_tip_link","gripper_finger2_finger_tip_link"; VA,VB=verts(A),verts(B)
def gap(q):
    MA,MB=world(A,q),world(B,q); pa=(MA@np.c_[VA,np.ones(len(VA))].T).T[:,:3]; pb=(MB@np.c_[VB,np.ones(len(VB))].T).T[:,:3]
    along=MB[:3,3]-MA[:3,3]; along/=np.linalg.norm(along); return (pb@along).min()-(pa@along).max()
print(" 원시값   rad     모델 간격(mm)")
for raw in (1000,900,800,700,600,500,400,300,200,100,0):
    q=(1000-raw)/1000*0.637; print(f"{raw:6d}  {q:.3f}   {max(gap(q)*1000,0):6.1f}" + ("" if gap(q)>=0 else "  (겹침→0)"))
